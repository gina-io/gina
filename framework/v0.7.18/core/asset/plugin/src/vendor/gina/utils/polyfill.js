/**
 * Object.assign
 * Ref.: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/assign
 *
 */
if (typeof Object.assign !== 'function') {
    // Must be writable: true, enumerable: false, configurable: true
    Object.defineProperty(Object, "assign", {
        value: function assign(target, varArgs) { // .length of function is 2
            'use strict';
            if (target === null || target === undefined) {
                throw new TypeError('Cannot convert undefined or null to object');
            }

            var to = Object(target);
            for (var index = 1; index < arguments.length; index++) {
                var nextSource = arguments[index];

                if (nextSource !== null && nextSource !== undefined) {
                for (var nextKey in nextSource) {
                    // Avoid bugs when hasOwnProperty is shadowed
                    if (Object.prototype.hasOwnProperty.call(nextSource, nextKey)) {
                    to[nextKey] = nextSource[nextKey];
                    }
                }
                }
            }
            return to;
        },
        writable: true,
        configurable: true
    });
}

if ( typeof(JSON.clone) == 'undefined' ) {
    /**
     * JSON.clone
     * Deep copy of a plain object or of an array; a value of another class is not copied, at any depth: the
     * copy holds the same object. The class is the function that the prototype names, so a field named
     * `constructor` is data like any other. An own key named `__proto__` is left out of the copy.
     *
     * This is the browser copy. Changes made here must be reflected in the server
     * implementation:
     *  - gina/utils/prototypes.json_clone.js
     *
     * @param {object} source
     * @param {object} [target]
     *
     * @returns {object} cloned JSON object
     **/
    var clone = function(source, target) {
        if (source == null || typeof source != 'object') return source;
        // #B1278 — the class is read from the prototype, not from a field named `constructor` (see the
        // server copy, which holds the same lines and their reasons).
        // was: if (source.constructor != Object && source.constructor != Array) return source;
        var proto = Object.getPrototypeOf(source), ctor = (proto) ? proto.constructor : undefined;
        if ( source === Object.prototype || ( typeof(ctor) != 'function' && typeof(ctor) != 'undefined' ) ) { ctor = Object }
        if (ctor !== Object && ctor !== Array) return source;

        // was: target = target || new source.constructor();
        target = target || ( Array.isArray(source) ? [] : {} );
        var i       = 0
            , len   = Object.getOwnPropertyNames(source).length || 0
            , keys  = Object.keys(source)
        ;

        while (i<len) {
            // #B1278 — an own `__proto__` key is left out (see the server copy)
            if (keys[i] === '__proto__') { i++; continue; }
            // #B849 — fill when the target has no OWN value for the key: read through the prototype
            // chain, a fresh target "had" `toString`, `valueOf`, `hasOwnProperty` or `count`, and the
            // inherited function was written back over the source's value (see the server copy).
            // was: target[keys[i]] = (typeof target[keys[i]] == 'undefined') ? clone(source[keys[i]], null) : target[keys[i]];
            target[keys[i]] = (typeof target[keys[i]] == 'undefined' || !Object.prototype.hasOwnProperty.call(target, keys[i])) ? clone(source[keys[i]], null) : target[keys[i]];
            i++;
        }
        i = null; len = null; keys = null;

        return target;
    };

    JSON.clone = clone;
    // WHY NOT USE SOMETHING ELSE ?
    // Could have been fine, but not working when you have references pointg to another object
    // return Object.assign({}, source);

    // Performences issue
    //return JSON.parse(JSON.stringify(source));
}

if ( typeof(JSON.escape) == 'undefined' ) {
    /**
     * JSON.escape
     * Escape special characters
     *
     * Changes made here must be reflected in:
     *  - gina/lib/prototypes.js
     *  - gina/framework/version/helpers/prototypes.js
     *  - gina/framework/version/core/asset/plugin/src/vendor/gina/js/utils/polyfill.js
     *
     * @param {object} jsonStr
     *
     * @returns {object} escaped JSON string
     **/
     var escape = function(jsonStr){
        try {
            return jsonStr
                       .replace(/\n/g, "\\n")
                       .replace(/\r/g, "\\r")
                       .replace(/\t/g, "\\t")
                   ;
        } catch (err) {
           throw err;
        }
    };

    JSON.escape = escape;
}