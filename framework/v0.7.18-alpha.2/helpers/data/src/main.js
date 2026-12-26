/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */


/**
* DataHelper
*
* @package     Gina.Lib.Helpers
* @author      Rhinostone <contact@gina.io>
* @api public
* */

function DataHelper(){

    /** imports */
    var isGFFCtx        = ( ( typeof(module) !== 'undefined' ) && module.exports ) ? false : true;
    // if (!isGFFCtx) {
    //     var console = require('./../../../lib/logger');
    // }

    encodeRFC5987ValueChars = function(str) {
        // return encodeURIComponent(str).
        //   // Bien que la RFC 3986 réserve "!", RFC 5987 ne réserve pas ce caractère,
        //   // il n'est donc pas nécessaire l'échapper
        //   replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)). // i.e., %27 %28 %29 %2a
        //   // on notera que l'encodage valide pour "*" est %2A et qui faut donc appeler toUpperCase()
        //   // pour encoder exactement.

        //   // Selon la RFC 5987 ce qui suit n'est pas nécessairement requis
        //   // on peut donc bénéficier d'un peu plus de lisibilité : |`^
        //   replace(/%(7C|60|5E)/g, (str, hex) => String.fromCharCode(parseInt(hex, 16)));

        // return encodeURIComponent(str).replace(/[!'()*]/g, function(c) {
        //     return '%' + c.charCodeAt(0).toString(16);
        //   });

        return encodeURIComponent(str).
        // Bien que la RFC 3986 réserve "!", RFC 5987 ne réserve pas ce caractère,
        // il n'est donc pas nécessaire l'échapper
        replace(/['()]/g, escape). // c'est-à-dire %27 %28 %29
        replace(/\*/g, '%2A').
            // Selon la RFC 5987 ce qui suit n'est pas nécessairement requis
            // on peut donc bénéficier d'un peu plus de lisibilité : |`^
            replace(/%(?:7C|60|5E)/g, unescape);
    };

    /**
     * Percent-decodes a string, returning the input UNCHANGED when it is not a
     * valid URI component. `decodeURIComponent` throws `URIError` on a malformed
     * escape (a bare `%`, `%zz`, or a truncated `%E0%A`). On the server request
     * path an attacker-controlled malformed `%` in a URL / query string would
     * otherwise reach an unguarded `decodeURIComponent`, throw, and — since the
     * framework runs no `uncaughtException` handler — take the whole bundle down
     * (#B30). Use this at every server-side decode of attacker-controllable
     * input where the decode is the genuine (first) decode and cannot simply be
     * dropped; it mirrors the try/decode/fallback-to-raw idiom already used in
     * the POST/PUT/PATCH body branches of `processRequestData`.
     *
     * @param {string} str - the value to decode
     * @returns {string} the decoded value, or the original string on URIError
     * @example
     *   safeDecodeURIComponent('a%20b'); // 'a b'
     *   safeDecodeURIComponent('100%');  // '100%'  (decodeURIComponent would throw URIError)
     */
    safeDecodeURIComponent = function(str) {
        try {
            return decodeURIComponent(str);
        } catch (err) {
            return str;
        }
    };

    /**
     * Like {@link safeDecodeURIComponent} but for whole-URI decoding: wraps
     * `decodeURI` (which leaves URI-reserved characters such as `/ ? #` intact —
     * used across the routing and error-handler paths to turn `%20` back into a
     * space without touching path separators). `decodeURI` throws the SAME
     * `URIError` as `decodeURIComponent` on a malformed escape, so an unguarded
     * call on the request URL / pathname crashes the bundle the same way (#B30) —
     * including from inside `throwError`, which would turn a graceful error into a
     * crash. Returns the input unchanged on a malformed escape.
     *
     * @param {string} str - the value to decode
     * @returns {string} the decoded value, or the original string on URIError
     * @example
     *   safeDecodeURI('/a%20b');  // '/a b'
     *   safeDecodeURI('/a%E0%A'); // '/a%E0%A'  (decodeURI would throw URIError)
     */
    safeDecodeURI = function(str) {
        try {
            return decodeURI(str);
        } catch (err) {
            return str;
        }
    };

    /**
     * Parses a request payload into a plain object (an array for a `[`-leading
     * document). Three input shapes:
     *
     * - a urlencoded string (`key=value&…`): split on `&`, then at the FIRST `=`,
     *   each key and value percent-decoded exactly ONCE after the split, bracket
     *   keys (`user[name]`, `item[0][id]`) nested; a value leaning `{`/`[` is
     *   parsed as JSON when it parses (JSON carries its own types, so a quoted
     *   `"true"` inside it stays a string) and kept verbatim otherwise; bare
     *   `true`/`false`/`on`/`null` stay strings, a value-less segment is dropped,
     *   a repeated key keeps the last value;
     * - a `{`/`[`-leading JSON document: parsed VERBATIM — never percent-decoded
     *   (#B589) — after the quoted-token casting on the document text
     *   (`"true"`/`"false"`/`"on"` → boolean, `"null"` in any case → null); a
     *   `[`-leading one gives an array whose object elements are parsed like a
     *   document of their own (bracket keys nested, the three prototype names
     *   dropped), each into its own object, and whose other elements are kept as
     *   they are (#B936, #B594);
     * - an object: stringified first, so it takes the document contract (the
     *   browser validator and DTO routes hand their fields over this way).
     *
     * An index in a bracket key builds a list while the whole input opens at most
     * 1,000 empty list slots; past that it is a key of an object (#B1276).
     *
     * A document that does not parse yields `undefined` (and one metadata-only
     * error line, #B590). A top-level `__proto__`/`constructor`/`prototype` key is
     * dropped on either path (#B592, #B446).
     *
     * @global
     * @param {string|object} bodyStr - urlencoded string, JSON document, or object
     * @returns {object|Array|undefined} the parsed object (an array for a `[`-leading
     *   document), or `undefined` for an invalid document
     * @example
     *   formatDataFromString('user[name]=Ada&tag=a%26b');   // { user: { name: 'Ada' }, tag: 'a&b' }
     *   formatDataFromString('{"active":"true","n":"2"}'); // { active: true, n: '2' }
     *   formatDataFromString({ q: 'a%20b' });               // { q: 'a%20b' }  (never decoded)
     *   formatDataFromString('[{"a[b]":"1"},2,null]');      // [ { a: { b: '1' } }, 2, null ]
     */
    formatDataFromString = function(bodyStr){

        if ( typeof(bodyStr) == 'object' && bodyStr !== null ) {
            bodyStr = JSON.stringify(bodyStr)
        } else if ( typeof(bodyStr) != 'string' ) {
            bodyStr = String(bodyStr);   // undefined / null / a number: `{}` after the split, as before
        }

        // #B588 / #B589 — was:
        //     try {
        //         bodyStr = decodeURIComponent(bodyStr);
        //     } catch (err) {
        //         // Already decoded - ignoring
        //     }
        //     // false & true case
        //     if ( /(\"false\"|\"true\"|\"on\")/.test(bodyStr) ) {
        //         bodyStr = bodyStr.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
        //     }
        //     if ( /(\"null\")/i.test(bodyStr) ) {
        //         bodyStr = bodyStr.replace(/\"null\"/ig, null);
        //     }
        // That whole-string decode ran BEFORE the urlencoded split, so an encoded `&`
        // or `=` inside one value became a separator (#B588); and on a JSON document
        // — which JSON.stringify never percent-encodes — it re-decoded value TEXT, so
        // `%22`/`%0A` produced invalid JSON and the whole input was dropped (#B589).
        // The quoted-token casting is a DOCUMENT feature and now runs inside
        // parseBody's document branch only; a urlencoded pair is never coerced (bare
        // tokens never were).

        return parseBody(bodyStr);
    }

    /**
     * Writes the elements of a parsed `[`-leading document into `obj` (#B936,
     * #B594). An element that is an object (not `null`, not an array) is parsed
     * like a document of its own, into its OWN object: bracket keys nest, and a
     * top-level `__proto__`, `constructor` or `prototype` key is dropped. Any
     * other element (a number, a string, a boolean, `null`, a nested array) is
     * kept as it is, as a value inside an object document is.
     *
     * @inner
     * @private
     * @param {Array} collection - the array `JSON.parse` returned
     * @param {Array} obj - the array the elements are written into
     * @param {object} budget - the document's budget of empty list slots, see parseLocalObj (#B1276)
     * @returns {Array} `obj`
     * @example
     *   parseCollection([{ 'a[b]': '1' }, 2, null], [], { n: 1000 }); // [ { a: { b: '1' } }, 2, null ]
     */
    var parseCollection = function (collection, obj, budget) {

        for(var i = 0, len = collection.length; i<len; ++i) {
            // #B936 / #B594 — was:
            //     obj[i] = parseObject(collection[i], obj);
            // parseObject wrote each element's pairs onto the root array and returned
            // it, so every slot held the array itself: a circular value that
            // JSON.stringify cannot serialize (a 500 on any route that renders it), and
            // an element that was not an object lost its value.
            obj[i] = ( collection[i] !== null && typeof(collection[i]) == 'object' && !Array.isArray(collection[i]) )
                ? parseObject(collection[i], {}, budget)
                : collection[i];
        }

        return obj
    }

    /**
     * Writes the pairs of a parsed JSON object into `obj`: a bracket key nests
     * (parseLocalObj), any other key is assigned as it is.
     *
     * @inner
     * @private
     * @param {object} tmp - the object `JSON.parse` returned
     * @param {object} [obj] - the object the pairs are written into
     * @param {object} [budget] - the document's budget of empty list slots, see parseLocalObj (#B1276)
     * @returns {object} `obj`
     * @example
     *   parseObject({ 'a[b]': '1', c: 2 }, {}, { n: 1000 }); // { a: { b: '1' }, c: 2 }
     */
    var parseObject = function (tmp, obj, budget) {
        var el      = []
            , key   = null
        ;

        if (!obj) {
            obj = {}
        }

        for (let o in tmp) {

            // #B592 — a top-level `__proto__` (an OWN key, which JSON.parse produces),
            // `constructor` or `prototype` assigned flat below would swap the prototype
            // of the RESULT object; drop the pair. Bracket paths are guarded per segment
            // inside parseLocalObj (#B446).
            if ( o === '__proto__' || o === 'constructor' || o === 'prototype' ) continue;
            // #B1300 — more than 64 `[`: dropped, and before the test below, which reads the rest of
            // the name again from each `[` that no `]` closes
            if ( o.split('[', 66).length > 65 ) continue;

            el[0]   = o;
            el[1]   = tmp[o];

            if ( /^(.*)\[(.*)\]/.test(el[0]) ) { // some[field] ?
                key = el[0].replace(/\]/g, '').split(/\[/g);
                obj = parseLocalObj(obj, key, 0, el[1], budget)
            } else {
                obj[ el[0] ] = el[1]
            }
        }

        return obj
    }

    /**
     * The one line a parse failure may log: the input's LENGTH and the error's NAME —
     * never the input, and never `err.message` (#B590). On the server the input is a
     * request body or the whole serialized query string, i.e. credentials and tokens
     * typed by a visitor; and this helper is browser-bundled, so the same line reaches
     * the console. The message is no safer than the input: a `JSON.parse` message can
     * quote the input itself — V8's "Unexpected token" form embeds the text around the
     * offending character, and JavaScriptCore's names the offending token.
     *
     * @inner
     * @private
     * @param {*} input - the text that failed to parse
     * @param {Error} err - the parse error
     * @returns {string} e.g. `42 chars (SyntaxError)`
     * @example
     *   describeParseFailure('{"a":', new SyntaxError('x')); // '5 chars (SyntaxError)'
     */
    var describeParseFailure = function(input, err) {
        var len  = ( typeof(input) == 'string' ) ? input.length : -1;
        var name = ( err && err.name ) ? err.name : 'Error';
        return len + ' chars (' + name + ')';
    };

    var parseBody = function(body) {
        var obj             = null
            , tmp           = null
            , arr           = null
            , isArrayType   = null
            , budget        = { n: 1000 }   // #B1276 — the empty list slots this document may open (parseLocalObj)
        ;
        if ( /^(\{|\[|\%7B|\%5B)/.test(body) ) {
            try {
                isArrayType = ( /^(\{|\%7B)/.test(body) ) ? false : true;
                obj = ( isArrayType ) ? [] : {};

                if ( /^(\%7B|\%5B)/.test(body) ) {
                    // a fully percent-encoded document (a direct caller's shape, never the
                    // request pipeline's): decoded ONCE, then treated like a raw document
                    body = decodeURIComponent(body)
                }
                // #B588 / #B589 — the quoted-token casting, moved here from
                // formatDataFromString: `"true"`/`"false"`/`"on"` -> boolean and `"null"`
                // (any case) -> null, on the DOCUMENT text only. An escaped occurrence
                // inside a longer value (`\"true\"`) never matches.
                if ( /(\"false\"|\"true\"|\"on\")/.test(body) ) {
                    body = body.replace(/\"false\"/g, false).replace(/\"true\"/g, true).replace(/\"on\"/g, true);
                }
                if ( /(\"null\")/i.test(body) ) {
                    body = body.replace(/\"null\"/ig, null);
                }
                tmp = JSON.parse(body)

                if ( Array.isArray(tmp) ) {
                    obj = parseCollection(tmp, obj, budget)
                } else {
                    obj = parseObject(tmp, obj, budget)
                }

                return obj
            } catch (err) {
                // #B590 — metadata only (see describeParseFailure); the leading character
                // is one of `{`, `[` or `%` here, by the branch's own test.
                // was: console.error('[365] could not parse body:\n' + body)
                console.error('[365] could not parse body: ' + describeParseFailure(body, err) + ', leading ' + body.charAt(0))
            }

        } else {
            // #B588 — the standard form algorithm (the WHATWG urlencoded parser): split
            // on `&`, split each pair at the FIRST `=`, then percent-decode the key and
            // the value exactly ONCE. The loop it replaces decoded each whole segment
            // BEFORE its `=` split (`field=a%3Db` lost everything after `a`), split on
            // every `=` keeping only the first two parts, decoded key and value once
            // more, let a `{`-leading segment REPLACE the accumulator and stop, dropped
            // a value that merely started with `{`/`[` when it was not JSON, skipped a
            // value containing `[object `, and probed values for a literal `{}":`. Kept
            // as before: a value-less segment is dropped, an empty value is `''`, a
            // repeated key keeps the last value, bracket keys nest through parseLocalObj,
            // and no bare-token coercion happens on this path.
            obj = {};
            arr = body.split(/&/g);

            var idx     = -1
                , key   = null
                , value = null
                , path  = null;

            for (var i = 0, len = arr.length; i < len; ++i) {
                if (!arr[i]) continue;

                idx = arr[i].indexOf('=');
                if (idx < 0) continue;                                   // a value-less segment: dropped, as before

                // #B30: malformed-%-safe decode (raw fallback, never a throw) — once, after the split.
                key   = safeDecodeURIComponent(arr[i].substring(0, idx));
                value = safeDecodeURIComponent(arr[i].substring(idx + 1));

                // #B592 — a whole key named after the prototype accessors would swap the
                // prototype of the result (a JSON-valued `__proto__`) or shadow it: drop the
                // pair. Bracket paths are guarded per segment inside parseLocalObj (#B446).
                if ( key === '__proto__' || key === 'constructor' || key === 'prototype' ) continue;
                // #B1300 — more than 64 `[`: dropped, before the test below (see parseObject)
                if ( key.split('[', 66).length > 65 ) continue;

                // a JSON value (`filter={"a":1}`, `list=[1,2]`, or their encoded forms) is
                // parsed when it parses and kept VERBATIM otherwise (`note={name}` is text)
                if ( /^[\{\[]/.test(value) ) {
                    try {
                        value = JSON.parse(value);
                    } catch (notAJsonValue) {
                        // not JSON after all — keep the text
                    }
                }

                if ( /^(.*)\[(.*)\]/.test(key) ) { // some[field] ?
                    path = key.replace(/\]/g, '').split(/\[/g);
                    obj  = parseLocalObj(obj, path, 0, value, budget)
                } else {
                    obj[ key ] = value
                }
            }

            return obj
        }
    }

    // var parseLocalObj = function(obj, key, k, value) {
    //     if ( typeof(obj[ key[k] ]) == 'undefined' ) {
    //         obj[ key[k] ] = {};
    //     }

    //     for (var prop in obj) {

    //         if (k == key.length-1) {

    //             if (prop == key[k]) {
    //                 obj[prop] = ( typeof(value) != 'undefined' ) ? value : '';
    //             }

    //         } else if ( key.indexOf(prop) > -1 ) {
    //             ++k;
    //             if ( !obj[prop][ key[k] ] )
    //                 obj[prop][ key[k] ] = {};


    //             parseLocalObj(obj[prop], key, k, value)

    //         }
    //     }

    //     return obj;
    // }

    /**
     * Nests ONE bracket-notation key path into an accumulator, in place:
     * `item[0][id]` is split into `['item','0','id']` and lands as
     * `{ item: [ { id: … } ] }`. A level is created as an array when the segment
     * below it is an index (see the rule below) and as an object otherwise. A level that
     * mixes indexes and names is an object keyed by both, whatever came first
     * (#B596): a name reaching a level that already holds an array copies the
     * array into an object before the walk goes on. A path carrying a
     * `__proto__`, `constructor` or `prototype` segment is dropped (#B446).
     * A segment is an index while it is a whole number written without a leading zero and the
     * document has opened at most 1,000 empty list slots; past that it is a name, and its level is
     * an object: `a[9999999]=1` gives `{ a: { 9999999: '1' } }` (#B1276).
     * A segment names a key of the document's own: `toString[x]=1` gives `{ toString: { x: '1' } }`.
     * A level that is not an object or a list (a number, a boolean) takes no nested field (#B1288).
     * A path of more than 65 segments (64 brackets) is dropped, like a reserved one (#B1300).
     * Callers start from an object accumulator; the leaf value is assigned as given.
     *
     * @inner
     * @private
     * @param {(object|Array)} obj - accumulator, mutated in place and returned
     * @param {Array<string>} key - the split key path, e.g. `['item','0','id']`
     * @param {number} k - current depth into `key` (callers pass 0)
     * @param {*} value - the leaf value
     * @param {object} [budget] - `{ n: <empty list slots left> }`, updated in place; start from an
     *   object accumulator and pass the same budget for every key of one document (#B1276). Left out,
     *   the call gets its own budget of 1,000.
     * @returns {(object|Array)} the accumulator
     *
     * @example
     *   parseLocalObj({}, ['item','0','id'], 0, 'x');   // { item: [ { id: 'x' } ] }
     *
     * @example
     *   // indexes first, then a name: one object, nothing lost
     *   var o = parseLocalObj({}, ['a','0'], 0, 'x');
     *   parseLocalObj(o, ['a','b'], 0, 'y');            // { a: { 0: 'x', b: 'y' } }
     *
     * @example
     *   // one budget for the keys of one document
     *   var budget = { n: 1000 }, d = {};
     *   parseLocalObj(d, ['a','900'], 0, 'x', budget);  // a: a list of 901 slots, 100 left
     *   parseLocalObj(d, ['b','900'], 0, 'y', budget);  // b: { 900: 'y' }
     */
    var parseLocalObj = function(obj, key, k, value, budget) {

        // #B1300 — a name nests 64 levels at most (65 segments); a deeper one is dropped whole,
        // like a reserved one. Inline, and the same text in both copies.
        if ( key.length > 65 ) {
            return obj;
        }

        // #B446 — a bracket-notation field name is client-supplied and every segment is
        // used as an assignment target below (`obj[ key[k] ] = ...`). `__proto__` is an
        // accessor on Object.prototype, so assigning through it mutates the prototype for
        // the whole process; `constructor`/`prototype` reach it in two hops. Measured
        // before the fix: `__proto__[polluted]=x`, `constructor[prototype][polluted]=x`
        // and the percent-encoded `%5F%5Fproto%5F%5F[polluted]=x` each polluted
        // Object.prototype while the parsed body still read `{}` — i.e. silently.
        // Drop the path rather than throwing: these names are never legitimate, and a
        // throw on the request-parse path would turn one bad field into a 500.
        // Kept INLINE (not a closure helper) because test/core/validator-send-formdata-
        // nesting.test.js extracts this function's source text and evals it standalone to
        // pin client/server parity — a helper call would be a ReferenceError there, and
        // the client-side twin in the validator plugin is inline for the same reason.
        for (var _s = 0, _sLen = key.length; _s < _sLen; ++_s) {
            if ( key[_s] === '__proto__' || key[_s] === 'constructor' || key[_s] === 'prototype' ) {
                return obj;
            }
        }

        // #B1288 — a level is an object or a list, and a segment names one of ITS OWN keys.
        // `obj[ key[k] ]` reads through the prototype chain: on `{}` the segment `toString`,
        // `hasOwnProperty` or gina's `count` read as a function, the walk went into it and the
        // last segment was assigned there, on a function that the whole process shares; under a
        // number or a boolean (a JSON value) the walk reached the methods of its prototype the
        // same way. A function, a number or a boolean is never a level: the nested field is
        // ignored (a text in the way is replaced, as before). A member that the level only inherits is absent: the segment gets a slot of
        // its own (`toString[x]=1` gives `{ toString: { x: '1' } }`). Inline, as the guard above.
        if ( obj === null || typeof(obj) != 'object' ) {
            return obj;
        }

        // #B1276 — a far index must not build a list of that length: `a[9999999]=1` gave a list of
        // 10,000,000 slots with one in use, and whatever walks a list by its length paid for every
        // slot. A document may open 1,000 empty list slots, in all: the caller that walks the
        // document passes one budget for all its keys. A segment is a list index while it is a
        // whole number written without a leading zero and the slots it opens fit in what is left;
        // otherwise it is a name, and its level is made an object HERE, before the look-ahead
        // below builds a list from it. A slot filled later is given back; those of a list that is
        // replaced or converted are not, or a repeated pair could open them again and again.
        // Inline, and the same text in both copies (helpers/data and the validator).
        if ( !budget || !(budget.n >= 0) ) {
            budget = { n: 1000 };
        }
        var slot = ( Array.isArray(obj) ) ? ~~key[k] : key[k];
        if ( Array.isArray(obj) ) {
            if ( slot >= obj.length ) {
                budget.n -= slot - obj.length;      // the slots skipped to reach this one
            } else if ( !(slot in obj) ) {
                ++budget.n;                         // an empty slot is filled: given back
            }
        }
        if ( /^\d+$/.test(key[k+1]) ) {
            // #B1288 — was: var level = obj[ slot ];
            var level = ( Object.prototype.hasOwnProperty.call(obj, slot) ) ? obj[ slot ] : undefined;
            if ( !/^(0|[1-9]\d{0,14})$/.test(key[k+1]) || +key[k+1] - ( Array.isArray(level) ? level.length : 0 ) > budget.n ) {
                if ( Array.isArray(level) ) {
                    obj[ slot ] = Object.assign({}, level);
                } else if ( level === null || typeof(level) == 'undefined' || typeof(level) == 'string' ) {
                    obj[ slot ] = {};
                }
            }
        }

        for (let i=0,len=key.length; i<len; i++) {
            // by default
            let _key = key[k];
            if (i == k) {
                // Array or Object ?
                // #B792 — was: if ( typeof(obj[ key[k] ]) == 'undefined' || typeof(obj[ key[k] ]) == 'string' ) {
                // A slot an earlier pair set to `null` (a JSON value like `a=[null]`, or a planted
                // array/object element) cannot hold children; descending into it below dereferenced
                // `null` and threw `Cannot read properties of null`. On the GET/HEAD `inheritedData`
                // path that throw had no try/catch and exited the bundle process (the #B591 SIGTERM
                // class — #B591 removed a DIFFERENT null seed and left this one). Treat a null slot
                // like a string one: replace it with a fresh container (last-write-wins) and descend
                // safely. A non-null primitive (number/boolean) still boxes and no-ops as before, so
                // only the crashing null case changes. The validator client twin carries the same guard.
                // #B1288 — was: if ( obj[ key[k] ] === null || typeof(obj[ key[k] ]) == 'undefined' || typeof(obj[ key[k] ]) == 'string' ) {
                if ( !Object.prototype.hasOwnProperty.call(obj, key[k]) || obj[ key[k] ] === null || typeof(obj[ key[k] ]) == 'undefined' || typeof(obj[ key[k] ]) == 'string' ) {
                    if ( Array.isArray(obj) ) {
                        // index
                        // _key = obj.length;
                        _key = ~~key[k];
                        obj[ _key ] = ( /^\d+$/.test(key[k+1]) ) ? [] : {};
                    } else {
                        obj[ key[k] ] = ( /^\d+$/.test(key[k+1]) ) ? [] : {};
                    }
                }

                // #B1288 — from here the slot is the level's own, or the walk stops: a level that could
                // not take the key (a frozen one, or a getter it inherits, as a Buffer's `buffer`) still
                // shows what it inherits, and that is neither walked nor assigned
                if ( !Object.prototype.hasOwnProperty.call(obj, _key) ) {
                    return obj;
                }

                // Assinging value
                if (k == key.length-1) {
                    let _value = ( typeof(value) != 'undefined' ) ? value : '';
                    if ( Array.isArray( obj[key[k]] ) ) {
                        obj[key[k]].push(_value);
                        // _key = (obj.length > 0) ? obj.length-1 : 0;
                        // obj[ _key ] = _value;
                    }
                    else {
                        obj[ key[k] ] = _value;
                    }
                    break;
                }
                // Assinging index or key
                else {
                    // #B591 — was:
                    //     if ( /^\d+$/.test(key[k]) && !Array.isArray(obj) ) {
                    //         obj = [];
                    //         // _key = (obj.length > 0) ? obj.length-1 : 0;
                    //     }
                    // That rebind meant "a numeric segment turns this level into an array", but
                    // it only rebound the LOCAL: the parent never saw the new array, the slot
                    // below was then seeded with null, and the recursion dereferenced it — every
                    // path through it threw a TypeError (`0[a]=1`, `a[x]=1&a[0][b]=2`), and from
                    // the GET/HEAD `inheritedData` call site that throw had no try/catch and
                    // exited the bundle process. Arrays are built by the look-ahead above (the
                    // slot is created as an array when the NEXT segment is numeric); a numeric
                    // segment under an object now simply creates a plain object slot, so
                    // `0[a]=1` nests as the key `0` holding `a`. The client twin in the
                    // validator plugin carries the same removal.
                    // Handle unstructured array from object
                    // E.G.: design[1][id] where design is starting with `1` index instead of `0`
                    // if ( Array.isArray(obj) ) {
                    //     // current Index
                    //     _key = ~~key[k];
                    //     // _key = (obj.length > 0) ? obj.length-1 : 0;
                    // }
                    // Init array or object
                    if ( typeof(obj[ _key ]) == 'undefined' ) {
                        // obj[ _key ] = ( /^\d+$/.test(key[k+1]) ) ? [] : {};
                        obj[ _key ] = null;
                    }

                    // #B596 — a segment that is not an index (`list[name]`) reaching an
                    // existing array: that level mixes indexes and names, so it becomes an
                    // OBJECT keyed by both (`"0"`, `"1"`, `"name"`), whatever came first.
                    // Before, the name was read as index 0 (`~~'name'`): a fresh `{}`
                    // replaced the first element, and the name became an array property
                    // that JSON drops. A level whose segments are all indexes stays an
                    // array. Identical in helpers/data `parseLocalObj` and the validator
                    // twin `nestBracketNotationKey` (pinned byte for byte).
                    if ( Array.isArray(obj[ _key ]) && !/^\d+$/.test(key[k+1]) ) {
                        obj[ _key ] = Object.assign({}, obj[ _key ]);
                    }

                    parseLocalObj(obj[ _key ], key, k+1, value, budget);
                }
            }
        }

        return obj;
    }

    /**
     * Framework-global alias of parseLocalObj (#B92-adjacent) — nests ONE
     * bracket-notation key path into an accumulator, leaf value assigned
     * verbatim. Exposed like formatDataFromString above so the server's
     * multipart text-field capture (core/server.js) reuses the SAME nesting
     * layer as the urlencoded path instead of a second copy. The client-side
     * form-validator carries a byte-faithful port under the same name (the
     * browser bundle cannot reach server helpers).
     *
     * @global
     * @param {object|array} obj - accumulator (mutated and returned)
     * @param {array} key - bracket-split key path, e.g. `item[0][id]` -> ['item','0','id']
     * @param {number} k - current depth (callers pass 0)
     * @param {*} value - leaf value, assigned verbatim
     * @param {object} [budget] - `{ n: <empty list slots left> }`, updated in place; start from an
     *   object accumulator and pass the same budget for every key of one document (#B1276). Left out,
     *   the call gets its own budget of 1,000.
     * @returns {object|array} the accumulator
     */
    nestBracketNotationKey = parseLocalObj;

} //EO DataHelper

if ( ( typeof(module) !== 'undefined' ) && module.exports ) {
    // Publish as node.js module
    module.exports  = DataHelper
} else if ( typeof(define) === 'function' && define.amd) {
    // Publish as AMD module
    define(function(){ return DataHelper() })
}