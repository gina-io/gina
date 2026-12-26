'use strict';
/**
 * #B1302, #B1304, #B1305, #B1307 — what a request sends is compared as text, and read once.
 *
 *   §01 the first level of a URL is text when the server decides whether the URL names a static file (#B1302, #B1304)
 *   §02 no expression of core/server.js is compiled from the text of a request: the named list
 *   §03 the allowed origin: tokens are looked for in a configured value only (#B1304)
 *   §04 the Range header (#B1304)
 *   §05 the form rules: trim, isJsonWebToken, the field names of a condition (#B1305)
 *   §06 the dotted names of a nested body stop at 64 levels (#B1307)
 *   §07 the browser bundle
 *
 * Arms named CONTROL are green before the change as well. Where a rewritten expression must accept what the old one did,
 * the old one is written here and both are asked the same texts. Four arms read a clock: the limit is 2 seconds, the
 * rewritten code needs a few milliseconds.
 */
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');
var path   = require('path');
var fs     = require('fs');

var FW    = require('../fw');
var strip = require('../strip-comments');

process.env.NODE_ENV_IS_DEV = process.env.NODE_ENV_IS_DEV || 'false';
require(path.join(FW, '../../utils/prototypes'));
require(path.join(FW, 'helpers'));
/* global getContext, setContext */
if (typeof getContext('gina') === 'undefined') { setContext('gina', { forms: null }); }
setContext('bundle', 'b1302bundle');

var SRV  = fs.readFileSync(path.join(FW, 'core/server.js'), 'utf8');
var CTRL = fs.readFileSync(path.join(FW, 'core/controller/controller.js'), 'utf8');
var MAIN = fs.readFileSync(path.join(FW, 'core/plugins/lib/validator/src/main.js'), 'utf8');
var FV   = require(path.join(FW, 'core/plugins/lib/validator/src/form-validator'));
var Validator = require(path.join(FW, 'core/plugins/lib/validator'));
var DIST = path.join(FW, 'core/asset/plugin/dist/vendor/gina/js/gina.js');

/** The one place where `needle` stands in `src`. */
function at(src, needle) {
    var i = src.indexOf(needle);
    assert.ok(i > -1, 'extraction control: `' + needle + '` is found');
    assert.equal(src.indexOf(needle, i + 1), -1, 'extraction control: `' + needle + '` is there once');
    return i;
}
/** `fn` under 2 seconds; the value it returns. */
function quick(fn) {
    var t = process.hrtime.bigint(), out = fn(), ms = Number((process.hrtime.bigint() - t) / 1000000n);
    assert.ok(ms < 2000, 'took ' + ms + ' ms');
    return out;
}
/** Every text of length 0 to `max` over `alphabet`. */
function texts(alphabet, max) {
    var out = [''], last = [''];
    for (var n = 0; n < max; ++n) {
        var next = [];
        last.forEach(function (s) { alphabet.forEach(function (c) { next.push(s + c); }); });
        out = out.concat(next); last = next;
    }
    return out;
}
/** A small generator with a fixed seed: the same texts on every run. */
function dice(seed) {
    return function (n) {
        seed = ( seed + 0x6D2B79F5 ) | 0;
        var t = Math.imul(seed ^ ( seed >>> 15 ), 1 | seed);
        t = ( t + Math.imul(t ^ ( t >>> 7 ), 61 | t) ) ^ t;
        return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) % n;
    };
}

// ─── 01 ──────────────────────────────────────────────────────────────────────
/* eslint-disable no-new-func */
var region = (function () {
    var a = at(SRV, 'var staticsArr  = self.conf[self.appName][self.env].publicResources;');
    var b = at(SRV, '// by default - used in `composeHeadersMiddleware`: see Default Global Middlewares (gna.js)');
    return SRV.slice(a, b) + '\nreturn true;\n}\nreturn false;';
})();
/** Whether the server takes `url` for a static file. `compiled` collects the patterns that the code builds. */
function isStatic(url, webroot, compiled) {
    var self = { appName: 'web', env: 'prod', conf: { web: { prod: {
        publicResources: ['/css/', '/app/css/', '/robots.txt'],
        server: { webroot: webroot || '/', coreConfiguration: { mime: { js: 'application/javascript', css: 'text/css', txt: 'text/plain', png: 'image/png' } } } } } } };
    var Pattern = function (source, flags) { if ( compiled ) { compiled.push(source); } return new RegExp(source, flags); };
    return new Function('self', 'request', 'isWebrootHandledByRouting', 'RegExp', region)(self, { url: url }, false, Pattern);
}
/* eslint-enable no-new-func */

describe('01 - does the URL name a static file', function () {
    it('01.1 - CONTROL: ordinary URLs keep their answer', function () {
        [['/css/a.css', true], ['/nodir/a.js', true], ['/a.b/x.js', true], ['//x.js', true], ['/%28x%29/y.js', true], ['/a/b/c/d.png', true], ['/a/', true],
            ['/x.js', false], ['/robots.txt', true], ['/page', false], ['/a/page', false], ['/a/b.unknown', false], ['/a/b.c', false], ['/', true]
        ].forEach(function (c) { assert.equal(isStatic(c[0]), c[1], c[0]); });
    });
    it('01.2 - CONTROL: under a webroot', function () {
        [['/app/css/a.css', true], ['/app/x/a.js', true], ['/app/.h/x.js', false], ['/app/.h/app/h/x.js', false], ['/other/a.js', true], ['/app/x.js', true]].forEach(function (c) { assert.equal(isStatic(c[0], '/app/'), c[1], c[0]); });
    });
    it('01.3 - #B1302: a folder name that is not a valid expression throws nothing', function () {
        ['/c++/x.js', '/(/a.js', '/[/x.js', '/a)/x.js', '/*/x.js', '/a{2,1}/x.js', '/\\/x.js'].forEach(function (u) {
            assert.doesNotThrow(function () { isStatic(u); }, u);
            assert.equal(isStatic(u), true, u);
        });
    });
    it('01.4 - #B1302: a folder name that is a valid expression is a folder name', function () {
        ['/(x)/y.js', '/a+/x.js', '/$/x.js', '/a?b/x.js', '/^a/x.js'].forEach(function (u) { assert.equal(isStatic(u), true, u); });
        assert.equal(isStatic('/a|x.js'), false, 'one level, not a listed file: the same answer as /x.js');
    });
    it('01.5 - #B1302: nothing of the URL is compiled', function () {
        var compiled = [];
        ['/css/a.css', '/nodir/a.js', '/x.js', '/(x)/y.js'].forEach(function (u) { isStatic(u, '/', compiled); });
        assert.deepEqual(compiled, []);
    });
    it('01.6 - #B1304: the ending of a long URL is found at once', function () {
        assert.equal(quick(function () { return isStatic('/.' + 'a'.repeat(60000) + '!'); }), false);
        assert.equal(quick(function () { return isStatic('/x/' + '.aa'.repeat(20000) + '!'); }), false);
    });
    it('01.7 - #B1304: the same endings as before, in the server and in its copy in the controller', function () {
        var OLD = /(\.([A-Za-z0-9]+){2}|\/)$/, literal = /\/\(\\\.\[A-Za-z0-9\]\{2,\}\|\\\/\)\$\//;
        assert.match(strip.all(SRV), literal); assert.match(strip.all(CTRL), literal);
        var NEW = /(\.[A-Za-z0-9]{2,}|\/)$/, seen = 0;
        texts(['a', 'Z', '0', '.', '/', '-', '\n'], 5).forEach(function (s) {
            var o = s.match(OLD), n = s.match(NEW);
            if ( o ) { ++seen; }
            assert.equal(n && n[0], o && o[0], JSON.stringify(s));
        });
        assert.ok(seen > 1000, 'control: ' + seen + ' texts have such an ending');
        [SRV, CTRL].forEach(function (s) { assert.equal(strip.all(s).indexOf('([A-Za-z0-9]+){2}'), -1); });
    });
});

// ─── 02 ──────────────────────────────────────────────────────────────────────
describe('02 - what core/server.js compiles', function () {
    /** Each argument is configuration, a certificate, a layout tag, a constant, or the escaped method. A new line here needs the same check. */
    var KNOWN = [
        "allowed[i].replace(/^[*]/, '')+'$'",
        "sslDetails.validFor[i].replace(/^\\*\\./, '') + '$'",
        "'/'+ bundleConf.host +'/'",
        "'(\\<'+ tag +'\\\\s+|\\>|\\/\\>|\\<\\/'+ tag +'\\>)', 'g'",
        "'^'+ webroot",
        "'^'+ bundleConf.publicPath",
        "'^' + bundleConf.staticResources[s].replace(/\\//g,'\\\\/')",
        "'^'+ hanlersPath",
        "'^/'+s",
        "'(' + corsMethod.replace(/\\,\\s+|\\s+\\,|\\,/g, '|') +')', 'i'",
        "escapeRegExpSource(method), 'i'",
        "'\\{\\s*(.*)\\s*\\}', 'g'"
    ];
    it('02.1 - each `new RegExp(` of the file is one of the twelve known ones: none is built from a URL, a header or a body', function () {
        var lines = strip.all(SRV).split('\n').filter(function (l) { return l.indexOf('new RegExp(') > -1; });
        assert.equal(lines.length, KNOWN.length, lines.map(function (l) { return l.trim(); }).join('\n'));
        lines.forEach(function (l) {
            var rest = l.slice(l.indexOf('new RegExp(') + 11).trim();
            assert.ok(KNOWN.some(function (k) { return rest.indexOf(k) === 0; }), 'not on the list: ' + l.trim());
        });
    });
});

// ─── 03 ──────────────────────────────────────────────────────────────────────
/* eslint-disable no-new-func */
/** The shipped rule, for a bundle `web` whose configured value is `value`. */
function originRule(value) {
    var decl = 'var allowOriginFor = function(request) {', a = at(SRV, decl), b = SRV.indexOf('\n    }\n', a);
    var side = function (hostname, header) { return { prod: { hostname: hostname, host: 'h', server: { protocol: 'http/1.1', scheme: 'https', port: 443, response: { header: header } } } }; };
    var self = { appName: 'web', env: 'prod', scope: 'local', conf: { web: side('https://web.example', { 'access-control-allow-origin': value }), api: side('https://api.example', {}), s: side('https://s.example', {}) } };
    return new Function('self', "'use strict';\n" + SRV.slice(a, b) + '\n    }\nreturn allowOriginFor;')(self);
}
/* eslint-enable no-new-func */
function ask(value, origin) { return originRule(value)({ headers: { origin: origin, host: 'web.example' } }); }

describe('03 - the allowed origin', function () {
    it('03.1 - CONTROL: the configured tokens are resolved', function () {
        assert.equal(ask('{api@proj}', 'https://x.example'), 'https://api.example');
        assert.equal(ask('{ api@proj }', 'https://x.example'), 'https://api.example');
        assert.equal(ask('{s@proj}', 'https://x.example'), 'https://s.example');
        assert.equal(ask('{api@proj}, {s@proj}, https://z.example', 'https://s.example'), 'https://s.example');
        assert.equal(ask('{api@proj}, {s@proj}, https://z.example', 'https://z.example'), 'https://z.example');
        assert.equal(ask('{api@proj}, {s@proj}', 'https://x.example'), null);
        assert.equal(ask('https://a.example', 'https://x.example'), 'https://a.example');
        assert.equal(ask('*', 'https://x.example'), '*');
        assert.equal(ask('}{', 'https://x.example'), '}{');
        assert.equal(ask('a{api@proj}b{s@proj}c', 'https://x.example'), 'ahttps://api.examplebhttps://s.examplec');
    });
    it('03.2 - CONTROL: an empty value keeps the origin of the request as it came', function () {
        ['https://x.example', '{api@proj}', 'a{b', '}{'].forEach(function (o) { assert.equal(ask('', o), o); });
    });
    it('03.3 - #B1304: a long origin is kept at once', function () {
        var o = '{' + 's'.repeat(3000);
        assert.equal(quick(function () { return ask('', o); }), o);
    });
    it('03.4 - #B1304: with an empty value, no expression looks for a token in the origin', function () {
        var code = strip.all(SRV);
        assert.equal(code.split('return ( isConfigured ) ? value.replace(re, originHostReplacement) : value').length - 1, 1);
        assert.equal(code.split('.replace(re, originHostReplacement)').length - 1, 1, 'the only place that runs the pattern');
        assert.equal(code.split('resolveTokens(').length - 1, 2, 'both values go through the one function');
    });
});

// ─── 04 ──────────────────────────────────────────────────────────────────────
/* eslint-disable no-new-func */
var parseRange = (function () {
    var a = at(CTRL, 'function _parseRangeHeader(header, size) {'), b = CTRL.indexOf('\n}\n', a);
    return new Function('return (' + CTRL.slice(a, b) + '\n});')();
})();
/* eslint-enable no-new-func */
/** The function as it was: the old expression, then the same arithmetic. */
function oldRange(header, size) {
    var m = header.match(/^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/);
    if ( !m || m[1] === '' && m[2] === '' ) { return null; }
    if ( m[1] === '' ) { var n = parseInt(m[2], 10); if ( n === 0 || size === 0 ) { return { unsatisfiable: true }; } return { start: size - n > 0 ? size - n : 0, end: size - 1 }; }
    var s = parseInt(m[1], 10), e;
    if ( size === 0 || s >= size ) { return { unsatisfiable: true }; }
    e = m[2] === '' ? size - 1 : parseInt(m[2], 10);
    return e < s ? null : { start: s, end: Math.min(e, size - 1) };
}

describe('04 - the Range header', function () {
    it('04.1 - the same answer as before for every short header', function () {
        var ranges = 0;
        texts([' ', '-', '0', '1', '23', '\t', ',', 'x'], 5).forEach(function (t) {
            ['bytes=' + t, ' bytes = ' + t, t].forEach(function (h) {
                var o = oldRange(h, 100);
                if ( o ) { ++ranges; }
                assert.deepEqual(parseRange(h, 100), o, JSON.stringify(h));
            });
        });
        assert.ok(ranges > 500, 'control: ' + ranges + ' headers name a range');
    });
    it('04.2 - #B1304: a long run of spaces is read at once', function () {
        ['bytes=' + ' '.repeat(90000) + 'x', 'bytes=0-' + ' '.repeat(90000) + 'x', ' '.repeat(90000) + 'x'].forEach(function (h) {
            assert.equal(quick(function () { return parseRange(h, 100); }), null);
        });
    });
});

// ─── 05 ──────────────────────────────────────────────────────────────────────
describe('05 - the form rules', function () {
    var OLD_TRIM = /^\s+|\s+$/g, OLD_JWT = /^[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.?[A-Za-z0-9-_.+/=]*$/;
    function rule(value, r) { return Validator({ f: r }, { f: value }, 'own'); }

    it('05.1 - `trim` removes the same characters as before', function () {
        var ends = ['\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\ufeff', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\u180e', '\u200b', '\u0085', ''];
        ends.forEach(function (a) { ends.forEach(function (b) {
            var v = a + 'x y' + b;
            assert.equal(rule(v, { trim: true }).data.f, v.replace(OLD_TRIM, ''), JSON.stringify(v));
        }); });
        assert.equal(rule('  x  ', { trim: false }).data.f, '  x  ', 'control: only when it is asked for');
    });
    it('05.2 - #B1305: a long run of spaces inside a value is read at once', function () {
        var v = 'x' + ' '.repeat(80000) + 'x';
        assert.equal(quick(function () { return rule(v, { trim: true }).data.f; }), v);
    });
    it('05.3 - #B1305: `isJsonWebToken` gives the same verdict as before for every short text', function () {
        var src = fs.readFileSync(path.join(FW, 'core/plugins/lib/validator/src/form-validator.js'), 'utf8');
        var a = src.indexOf("self[el]['isJsonWebToken']"), m = strip.all(src.slice(a, a + 3000)).match(/var rgx\s*=\s*\/(.+)\/;/), yes = 0;
        assert.ok(a > -1 && m, 'extraction control: the expression is found');
        var now = new RegExp(m[1]);
        texts(['a', 'Z', '9', '-', '_', '=', '.', '+', '/', '!'], 5).forEach(function (t) {
            var o = OLD_JWT.test(t);
            if ( o ) { ++yes; }
            assert.equal(now.test(t), o, JSON.stringify(t));
        });
        assert.ok(yes > 1000, 'control: ' + yes + ' texts pass');
        assert.equal(quick(function () { return now.test('a.' + 'a'.repeat(90000) + '!'); }), false);
    });
    it('05.4 - CONTROL: `isJsonWebToken` through the validator', function () {
        assert.equal(rule('aa.bb.cc', { isJsonWebToken: true }).isValid(), true);
        assert.equal(rule('aa', { isJsonWebToken: true }).isValid(), false);
    });

    /** The function as it was: every name listed, then one expression of all of them. */
    function oldTokens(text, names, resolve) {
        var list = [];
        names.forEach(function (n) { n = String(n); if ( n !== '' && list.indexOf(n) < 0 ) { list.push(n); } });
        if ( !list.length ) { return text; }
        list.sort(function (a, b) { return b.length - a.length || ( a < b ? -1 : ( a > b ? 1 : 0 ) ); });
        var esc = function (s) { return s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&'); };
        return String(text).replace(new RegExp('\\$(' + list.map(esc).join('|') + ')(?![A-Za-z0-9_-])', 'g'), function (token, name) { return resolve(name, token); });
    }
    it('05.5 - the tokens of a condition are replaced as before', function () {
        var roll = dice(1305), names = ['a', 'ab', 'a-b', 'a.b', 'a[b]', 'b', '$a', 'toString', 'constructor', '__proto__', 'count', '', 'a b', '1'], bits = ['$', '$a', '$ab', '$a-b', '$a[b]', '$toString', '$__proto__', '$1', 'a', 'b', '-', '.', '[b]', ' === ', 'constructor', '1', ' ', 'x', '$$'], moved = 0;
        for (var i = 0; i < 20000; ++i) {
            var t = '', n = roll(9), l = [], k = roll(6);
            while ( n-- ) { t += bits[roll(bits.length)]; }
            while ( k-- ) { l.push(names[roll(names.length)]); }
            var f = function (name, token) { return '<' + name + '|' + token + '>'; }, o = oldTokens(t, l, f);
            if ( o !== t ) { ++moved; }
            assert.equal(FV.substituteFieldTokens(t, l, f), o, JSON.stringify([t, l]));
        }
        assert.ok(moved > 1000, 'control: ' + moved + ' texts hold a token');
    });
    it('05.6 - #B1305: only the names that a condition refers to are compiled', function () {
        var names = [], i = 0, scanned = 0, indexOf = Array.prototype.indexOf, out;
        for (; i < 20000; ++i) { names.push('field' + i); }
        Array.prototype.indexOf = function () { scanned += this.length; return indexOf.apply(this, arguments); };
        try { out = FV.substituteFieldTokens('$field7 === $field19999', names, function (n) { return n.toUpperCase(); }); [1].indexOf(1); } finally { Array.prototype.indexOf = indexOf; }
        assert.equal(out, 'FIELD7 === FIELD19999');
        assert.ok(scanned > 0, 'control: the count sees a call');
        assert.ok(scanned < 1000, 'elements read: ' + scanned);
    });
});

// ─── 05 bis ──────────────────────────────────────────────────────────────────
describe('05 bis - the filters of a collection', function () {
    var Collection = require(path.join(FW, 'lib/collection'));
    it('05.7 - CONTROL: the spaces around a filtered value are left out', function () {
        assert.deepEqual(new Collection([{ name: 'a' }, { name: 'b' }]).find({ name: '!=  \t a \u00a0' }).map(function (o) { return o.name; }), ['b']);
    });
    it('05.8 - #B1305: a long run of spaces inside a filtered value is read at once', function () {
        assert.equal(quick(function () { return new Collection([{ name: 'a' }]).find({ name: '!= x' + ' '.repeat(90000) + 'x' }).length; }), 1);
    });
});

// ─── 06 ──────────────────────────────────────────────────────────────────────
/* eslint-disable no-new-func */
var augment = (function () {
    var a = at(MAIN, 'var backendIsPlainObject = function (value) {'), b = MAIN.indexOf('var backendAliasToBracketName = function', a);
    assert.ok(b > a, 'extraction control: the end of the alias map is found');
    return new Function(MAIN.slice(a, MAIN.lastIndexOf('/**', b)) + '\nreturn backendAliasAugment;')();
})();
/* eslint-enable no-new-func */
/** `n` levels below `k`, then the fields `leaves`. */
function nest(n, leaves) { var o = leaves; while ( n-- > 1 ) { o = { a: o }; } return { k: o }; }

describe('06 - the dotted names of a nested body', function () {
    it('06.1 - CONTROL: 1 to 64 levels get their names', function () {
        [1, 2, 64].forEach(function (n) {
            var fields = {}, out = augment(fields, nest(n, { x: 1, y: 2 })), base = 'k' + '.a'.repeat(n - 1);
            assert.equal(out.count, 2, n + ' levels');
            assert.deepEqual([fields[base + '.x'], fields[base + '.y']], [1, 2]);
        });
    });
    it('06.2 - #B1307: a field more than 64 levels below its root gets none, the ones above keep theirs', function () {
        var data = nest(65, { x: 1 }), fields = {}, out;
        data.k.near = 'n'; data.z = { w: 3 };
        out = augment(fields, data);
        assert.deepEqual(Object.keys(fields).sort(), ['k.near', 'z.w']);
        assert.equal(out.count, 2);
        assert.equal(augment({}, nest(3000, { x: 1, y: 2 })).count, 0);
    });
    it('06.4 - #B1307: under a dotted name of more than 1,024 characters no field gets one', function () {
        [[1024, 2], [1025, 0], [16000, 0]].forEach(function (c) {
            var data = {}, fields = {};
            data['k'.repeat(c[0])] = { x: 1, y: 2 };
            assert.equal(augment(fields, data).count, c[1], c[0] + ' characters');
            assert.equal(Object.keys(fields).length, c[1]);
        });
        // the whole dotted name counts, not each part
        var deep = { a: {} }; deep.a['b'.repeat(1021)] = { x: 1 }; assert.equal(augment({}, deep).count, 1);
        deep = { a: {} }; deep.a['b'.repeat(1023)] = { x: 1 }; assert.equal(augment({}, deep).count, 0);
    });
    it('06.3 - CONTROL: a rule on a nested field is applied, and the body is handed over whole', function () {
        var data = nest(3, { mail: 'nope' }), v = Validator({ 'k[a][a][mail]': { isEmail: true } }, data, 'own');
        assert.equal(v.isValid(), false);
        data = nest(80, { x: 1 }); data.email = 'a@b.co';
        v = Validator({ email: { isRequired: true, isEmail: true } }, data, 'own');
        assert.equal(v.isValid(), true);
        assert.deepEqual(v.data, data);
    });
});

// ─── 07 ──────────────────────────────────────────────────────────────────────
describe('07 - the browser bundle', function () {
    it('07.1 - carries the form rules and the limit of 64 levels', function () {
        var js = fs.readFileSync(DIST, 'utf8');
        assert.equal(js.split('this.value = this.value.trim();').length - 1, 1);
        assert.equal(js.split("source.indexOf('$' + name) > -1").length - 1, 1);
        assert.equal(js.split('if ( pathSoFar.length > 64 || base.length > 1024 ) { return }').length - 1, 1);
        assert.equal(js.split('var right = fs.slice(op.length).trim();').length - 1, 1);
    });
});
