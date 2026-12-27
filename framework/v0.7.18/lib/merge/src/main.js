'use strict';
/**
 * @module lib/merge
 * @description Deep-merge utility. Exported as a single function `merge(target, source [, override])`.
 * Works in Node.js (CommonJS) and browser (AMD / GFF) contexts.
 *
 * - Objects are merged recursively.
 * - Missing keys are always filled from `source`; on a CONFLICTING key the
 *   `target` value is preserved by default. A key the target holds only through
 *   `Object.prototype` (`toString`, `valueOf`, `hasOwnProperty`, `count`…) is a
 *   MISSING key and is filled (#B845); a key the target owns, or inherits from
 *   any other prototype (an entity's query methods, a class's own `toString`),
 *   is a conflict.
 * - Pass `true` as the last argument (`override`) to make `source` win instead.
 * - Arrays of primitives merge as an ordered union: the target's elements first,
 *   then every source element the result lacks. A number the source repeats more
 *   often than the result is topped up to the source's count (`[25]` + `[25,25]`
 *   gives `[25,25]`), a value already present is never pushed again, and merging
 *   the same source a second time is a no-op (#B436). A `NaN` is present once the
 *   result holds one, and it is never topped up (`[1,NaN]` + `[NaN,2]` gives
 *   `[1,NaN,2]`, #B1091). A nested array is merged once per level.
 *
 * @example
 * var merge = require('lib/merge');
 * var result = merge({ a: 1 }, { b: 2 }); // { a: 1, b: 2 }
 * merge({ a: 1 }, { a: 9 });       // { a: 1 }  — default: target wins on conflicts
 * merge({ a: 1 }, { a: 9 }, true); // { a: 9 }  — override: source wins
 */

/**
 * Merge factory — returns the `browse` function as the public API.
 * `module.exports = Merge()` exports `browse` directly.
 *
 * @private
 */
function Merge() {

    /**
     * #B446 — keys that must never be written through by a merge. `__proto__` is an
     * accessor on Object.prototype, so assigning it walks through to the prototype;
     * `constructor`/`prototype` reach it in two hops. JSON.parse produces an OWN
     * `__proto__` key, so an own-property check alone does NOT stop this — the key
     * name has to be rejected as well. Request bodies reach merge directly
     * (core/server.js:6657 merges JSON.parse output as the SOURCE), so this is a
     * request-path guard, not a defensive nicety.
     *
     * Key rejection is the WHOLE guard, deliberately. The first cut of #B446 also
     * skipped inherited enumerable source properties, which broke every entity in
     * the model registry: the model layer round-trips entity instances through
     * merge — the in-tree path is the relations assembly (core/model/entity.js),
     * and the registry's setModel (lib/model.js), while it has no in-tree caller,
     * is published through the modelUtil context and stays consumer-reachable —
     * and all six SQL connectors attach their .sql-derived query methods to the
     * PROTOTYPE, so an own-only copy silently dropped them
     * (`db.xEntity.getOneById is not a function`). merge therefore copies the
     * chain, as it always has; only these three key names are refused.
     *
     * @param {string} k - candidate key
     * @returns {boolean} true when the key must be skipped
     * @private
     */
    var isUnsafeMergeKey = function(k) {
        return k === '__proto__' || k === 'constructor' || k === 'prototype';
    };

    var hasOwn = Object.prototype.hasOwnProperty;

    /**
     * #B845 — true when `value`, already read as `target[name]`, is not the target's
     * own property and is exactly what Object.prototype supplies for that name: the
     * target holds it only THROUGH Object.prototype (`toString`, `valueOf`,
     * `hasOwnProperty`, gina's installed `count`…). For the fill-only rule such a key
     * is a MISSING key. A value inherited from any other prototype (an entity's
     * `.sql`-derived query methods, a class's own `toString`) is not matched, so the
     * documented target-wins rule still applies to it.
     *
     * @param {object} target - the object being filled
     * @param {string} name   - the key under test
     * @param {*}      value  - `target[name]`, as read through the prototype chain
     * @returns {boolean} true when the key counts as missing on `target`
     * @private
     */
    var isHeldThroughObjectPrototype = function(target, name, value) {
        return !hasOwn.call(target, name) && value === Object.prototype[name];
    };

    var newTarget           = []
        , originalValueshasBeenCached = false
        //, keyComparison     = 'id' // use for collections merging [{ id: 'val1' }, { id: 'val2' }, {id: 'val3' }, ...]
    ;


    /**
     * Deep-merge `source` into `target` and return the merged result.
     * This function is exported directly as `module.exports`.
     *
     * @memberof module:lib/merge
     * @function merge
     *
     * @param {object|Array} target    - Target (base) object or array
     * @param {object|Array} source    - Source object or array to merge into target
     * @param {boolean}      [override=false] - Pass `true` to let `source` overwrite existing target keys; by default they are preserved
     * @returns {object|Array} Merged result. An object `target` is mutated and
     *   returned; an array merge usually returns a new array. `source` is never
     *   rewritten: inside an object both sides hold, a subtree the target lacks is
     *   referenced, not walked (#B428), while a key the target lacks at the top level
     *   is copied, an array through the array merge and an object as a shallow copy
     *   whose arrays are merged the same way; with `override` such a top-level array
     *   is the source's own array (#B1078)
     *
     * @example
     * merge({ a: 1 }, { b: 2 })          // { a: 1, b: 2 }
     * merge({ a: 1 }, { a: 9 })          // { a: 1 }  — default: target wins
     * merge({ a: 1 }, { a: 9 }, true)    // { a: 9 }
     * merge([1, 2],   [3, 4])            // [1, 2, 3, 4]
     * merge([1, 2],   [3, 4], true)      // [3, 4]
     * merge({ a: [null, 'x'] }, { a: [null, 'x'] })  // { a: [null, 'x'] } — null elements are preserved (#B226)
     * merge({ ports: [8080, 8124] }, { ports: [8124] })  // { ports: [8080, 8124] } — a value already present is not pushed again (#B436)
     * merge([1, NaN], [NaN, 2])          // [1, NaN, 2] — a NaN the result holds is present too (#B1091)
     * merge({}, { toString: 'x' })        // { toString: 'x' } — a key held only through Object.prototype is missing, so it is filled (#B845)
     */
    var browse = function (_target, _source) {

        var target = _target, source = _source;

        // clone target & source to prevent mutations from the originals
        if (!originalValueshasBeenCached) {
            if ( typeof(_target) == 'object' && Array.isArray(_target) ) {
                // target = _target.slice();
            } else if ( typeof(_target) == 'object' ) {
                // try {
                    // if ( typeof(_target['modelUtil']) != 'undefined' && typeof(_target['loggerInstance']) != 'undefined' ) {
                    //     console.info('Pause ... this is something')
                    // }
                    // target = JSON.clone(_target);
                // } catch(cloneErr) { // might be a complex object
                //     console.warn('Merge ignoring complex object backup: '+ cloneErr.stack);
                // }
            }

            // if ( typeof(_source) == 'object' && Array.isArray(_source) ) {
            //     source = _source.slice();
            // } else if ( typeof(_source) == 'object' && !Array.isArray(_source) ) {
            //     source = JSON.clone(_source);
            // }

            originalValueshasBeenCached = true;
        }

        if ( typeof(target) == 'undefined' ) {
            target = ( typeof(source) != 'undefined' && Array.isArray(source)) ? [] : {}
        }


        var override = false;
        if (( typeof(arguments[arguments.length-1]) == 'boolean' )) {
            override = arguments[arguments.length-1]
        }

        var i = 1;
        var length = arguments.length;

        var options, /**name,*/ src, copy, copyIsArray, clone;



        // Handle case when target is a string or something (possible in deep copy)
        if (typeof(target) !== 'object' && typeof(target) !== 'function') {
            if (override) {
                if (typeof(arguments[2]) == 'undefined') {
                    target = arguments[1]
                } else {
                    target = arguments[2]
                }
            } else {
                if (typeof(arguments[0]) == 'undefined') {
                    target = arguments[1]
                } else {
                    target = arguments[0]
                }
            }

        } else {
            for (; i < length; ++i) {
                // Only deal with non-null/undefined values
                if ( typeof(arguments[i]) != 'boolean' && ( options = arguments[i]) != null) {
                    if ( typeof(options) != 'object') {
                       target = options;
                       break;
                    }

                    // both target & options are arrays
                    if ( Array.isArray(options) && Array.isArray(target) ) {
                        target = mergeArray(options, target, override);
                    } else {
                        // Merge the base object
                        for (var name in options) {
                            // #B446 — reject prototype-reaching key names.
                            if ( isUnsafeMergeKey(name) ) { continue }

                            if (!target) {
                                target = { name: null }
                            }

                            src     = target[ name ];
                            copy    = options[ name ];


                            // Prevent never-ending loop
                            if (target === copy) {
                                continue
                            }
                            // #B428 — a value merged into ITSELF is identity: skip it.
                            // A key the target lacks is grafted by reference below
                            // (`clone[ prop ] = copy[ prop ]`), then the recursion
                            // `browse(clone, copy)` met that graft with src === copy and
                            // merged every array inside it with itself, writing the
                            // copies back INTO the caller's object (identity churn +
                            // silent primitive dedupe). Object/array references only —
                            // equal primitives keep the original path.
                            if (copy !== null && typeof(copy) == 'object' && src === copy) {
                                continue
                            }

                            // Recurse if we're merging plain objects or arrays
                            if (
                                copy
                                && (
                                    isObject(copy) ||
                                    ( copyIsArray = Array.isArray(copy) )
                                )
                            ) {

                                var createMode = false;
                                if (copyIsArray) {
                                    copyIsArray = false;
                                    //clone = src && Array.isArray(src) ? src : [];
                                    if ( src && Array.isArray(src) ) {
                                        clone = src || []
                                    } else if ( isObject(src) ) {
                                        clone = src || {};
                                        target[ name ] = clone;
                                        continue
                                    } else {
                                        clone = []
                                    }

                                    newTarget = clone;
                                    clone = mergeArray(copy, clone, override);
                                    target[ name ] = clone;
                                    continue

                                } else {

                                    clone = src && isObject(src) ? src : null;

                                    if (!clone) {
                                        createMode = true;
                                        clone = {};
                                        // copy props
                                        for (var prop in copy) {
                                            // #B446
                                            if ( isUnsafeMergeKey(prop) ) { continue }

                                            clone[prop] = copy[prop]
                                        }
                                    }
                                }



                                //[proposal] Supposed to go deep... deep... deep...
                                if ( !override ) {
                                    // add those in copy not in clone (target)
                                    for (var prop in copy) {
                                        // #B446
                                        if ( isUnsafeMergeKey(prop) ) { continue }

                                        if (typeof(clone[ prop ]) == 'undefined') {
                                            if ( Array.isArray(copy[ prop ]) && Array.isArray(clone[ prop ]) ) {
                                                clone[ prop ] = mergeArray(copy[ prop ], clone[ prop ], override);
                                            } else {
                                                clone[ prop ] = copy[ prop ] // don't override existing
                                            }
                                        } else if ( createMode && Array.isArray(copy[ prop ]) && Array.isArray(clone[ prop ]) ) {
                                            // #B436 — createMode has no recursion below, so this is its one
                                            // pass; on an existing level the `browse(clone, copy)` recursion
                                            // that follows merges this array itself, and merging it here too
                                            // walked every nested array twice (and replaced an array SHARED
                                            // by both sides with a deduped copy, past the #B428 identity guard)
                                            clone[ prop ] = mergeArray(copy[ prop ], clone[ prop ], override);
                                        }
                                    }

                                    // Never move original objects, clone them
                                    if (typeof(src) != 'boolean' && !createMode ) {//if property is not boolean

                                        // Attention: might lead to a `Maximum call stack size exceeded` Error message
                                        target[ name ] = browse(clone, copy, override);

                                    } else if (createMode) {
                                        target[ name ] = clone;
                                    }

                                } else {

                                    for (var prop in copy) {
                                        // #B446
                                        if ( isUnsafeMergeKey(prop) ) { continue }

                                        if ( typeof(copy[ prop ]) != 'undefined' ) {
                                            //clone[prop] = copy[prop]
                                            if ( Array.isArray(copy[ prop ]) && Array.isArray(clone[ prop ]) ) {
                                                clone[ prop ] = mergeArray(copy[ prop ], clone[ prop ], override);
                                            } else {
                                                clone[ prop ] = copy[ prop ] // don't override existing
                                            }
                                        } else if ( Array.isArray(copy[ prop ]) && Array.isArray(clone[ prop ]) ) {
                                            clone[ prop ] = mergeArray(copy[ prop ], clone[ prop ], override);
                                        }
                                    }

                                    target[ name ] = clone;
                                }

                            } else if (copy !== undefined) {
                                //[proposal] Don't override existing if prop defined or override @ false
                                // #B845 — `src` is read THROUGH the prototype chain (`src = target[ name ]`
                                // above), so on a plain target a key named after an Object.prototype
                                // member (`toString`, `hasOwnProperty`, gina's `count`…) read as an
                                // existing value, and the inherited FUNCTION was written back here as an
                                // own key over the source's value — a PUT form field so named reached
                                // the action as nothing. A value the target holds only through
                                // Object.prototype is not the target's: it is filled. Any other
                                // inherited value keeps the target-wins rule (see the helper).
                                // was: if ( typeof(src) != 'undefined' && src != null && src !== copy && !override ) {
                                if (
                                    typeof(src) != 'undefined'
                                    && src != null
                                    && src !== copy && !override
                                    && !isHeldThroughObjectPrototype(target, name, src)
                                ) {
                                    target[ name ] = src;
                                } else {
                                    target[ name ] = copy;
                                }

                            }
                        }
                    }
                }

            }

        }

        newTarget = [];
        originalValueshasBeenCached = false;

        return target;
    };

    /**
     * #B1078 — true when the id-keyed collection loop of `mergeArray` (its
     * non-override branch) would push nothing, so its result is the target's copy
     * as it stands. That loop compares each element of a deep clone of `options`
     * with the ids of `newTarget`: it pushes a clone only when the clone's key is
     * not among those ids, and its scan stops for good at the first element that is
     * null or whose clone lacks the key. When every element before that point has a
     * key the target already holds, the loop pushes nothing, yet it rescans
     * `options` to its end once per target element: about N^3 steps with the
     * `indexOf` it used per step, N^2 with the `Set` below, for a collection merged
     * into an empty target or one holding the same ids.
     *
     * Each key is read as the server's `JSON.clone` hands it to the loop: a plain
     * object or array is copied by its own keys (an own key holding `undefined`
     * becomes `null`), and any other value is the element itself. The browser's
     * copy (polyfill.js) copies only enumerable own keys and keeps an own
     * `undefined`, which can only stop its scan sooner, so a true answer holds there
     * too. For the one key name the two copies treat apart, `'undefined'`, for
     * `'__proto__'` (both copies leave that own key out, so the loop reads the
     * prototype) and for a `keyComparison` that is
     * not a string, the answer is false. Only a string,
     * boolean, null or non-NaN number key can be matched; any other key returns
     * false, and the loop decides, as before.
     *
     * @inner
     * @private
     * @param {Array}  options       - Source array (the loop's `_options`, before its clone)
     * @param {Array}  newTarget     - The target's copy the loop starts from
     * @param {string} keyComparison - The key the collection is compared on
     * @returns {boolean} true when the loop would leave `newTarget` unchanged
     *
     * @example
     * collectionAddsNothing([{ id: 'a' }], [{ id: 'a' }, { id: 'b' }], 'id') // true
     * collectionAddsNothing([{ id: 'c' }], [{ id: 'a' }], 'id')              // false
     */
    var collectionAddsNothing = function(options, newTarget, keyComparison) {
        var ids = new Set(), t = 0, tLen = newTarget.length, n = 0, nLen = options.length, el = null, key = null, proto = null, ctor = null;
        // the server's JSON.clone skips an own key named 'undefined' and the browser's
        // copies it: for that name, or a key that is not a string, the loop decides
        if ( typeof(keyComparison) != 'string' || keyComparison === 'undefined' ) { return false }
        // an own key named '__proto__' (JSON.parse yields one) is left out by both clones
        // (#B1278), so the loop reads the prototype where this check reads the value
        if ( keyComparison === '__proto__' ) { return false }
        for (; t < tLen; ++t) {
            // the loop's own id list skips the same null slots
            if (newTarget[t] == null) { continue }
            // #B1281 — by the key of `heldKey`; was: ids.add(newTarget[t][keyComparison])
            key = newTarget[t][keyComparison];
            ids.add( ( typeof(key) == 'number' ) ? '#' + key : ( typeof(key) == 'string' ) ? '"' + key : key );
        }
        for (; n < nLen; ++n) {
            el = options[n];
            // a null element stops the loop's scan: nothing after it is read
            if (el == null) { return true }
            // #B1278 — the class as JSON.clone reads it: the function that the prototype names,
            // never an own field named `constructor`
            proto = ( typeof(el) == 'object' ) ? Object.getPrototypeOf(el) : null;
            ctor  = (proto) ? proto.constructor : undefined;
            if ( el === Object.prototype || ( typeof(ctor) != 'function' && typeof(ctor) != 'undefined' ) ) { ctor = Object }
            // was: if ( typeof(el) != 'object' || ( el.constructor != Object && el.constructor != Array ) ) {
            if ( ctor !== Object && ctor !== Array ) {
                // JSON.clone hands back anything but a plain object or array as is
                key = el[keyComparison];
            } else if ( !hasOwn.call(el, keyComparison) ) {
                // the clone holds only own keys
                key = ( Array.isArray(el) ) ? [][keyComparison] : {}[keyComparison];
            } else {
                key = el[keyComparison];
                if ( typeof(key) == 'undefined' ) { key = null }
            }
            // a clone with no key stops the loop's scan too
            if ( typeof(key) == 'undefined' ) { return true }
            if (
                !(
                    typeof(key) == 'string'
                    || typeof(key) == 'boolean'
                    // undefined returned above, so `== null` is the null key here
                    || key == null
                    || ( typeof(key) == 'number' && key === key )
                )
            ) {
                return false
            }
            if ( !ids.has( ( typeof(key) == 'number' ) ? '#' + key : ( typeof(key) == 'string' ) ? '"' + key : key ) ) { return false }
        }
        return true
    };

    /**
     * Whether `x` is `NaN`, the one value that is not equal to itself (#B1091): the
     * primitive push in `mergeArray` passes it to `some()`, because `indexOf` never
     * finds a `NaN`.
     *
     * @inner
     * @private
     * @param {*} x - An element of the array being merged into
     * @returns {boolean} true when `x` is `NaN`
     *
     * @example
     * [1, NaN].some(isNaNElement)   // true
     * [1, 'NaN'].some(isNaNElement) // false
     */
    var isNaNElement = function(x) {
        return x !== x;
    };

    /**
     * #B1281 — the key under which a value is kept in a Map or a Set of this file: a number or a
     * text by a text of its own, anything else by itself. Two values share a key when `===` finds
     * them equal (`0` and `-0`), and `NaN` has one. A number, or a text that reads as one, is
     * never a key as it is: keep it so (`test/lib/merge-long-lists-b1281.test.js`, 02.10).
     *
     * @inner
     * @private
     * @param {*} value
     * @returns {*} the key
     *
     * @example
     * heldKey(1)   // '#1'
     * heldKey('1') // '"1'
     */
    var heldKey = function(value) {
        return ( typeof(value) == 'number' ) ? '#' + value : ( typeof(value) == 'string' ) ? '"' + value : value;
    };

    /**
     * #B1281 — the ids that a merged collection holds: the `add` and `has` of a Set, under `heldKey`.
     *
     * @inner
     * @private
     * @constructor
     * @param {Array} ids - The ids held at the start
     *
     * @example
     * new IdSet([1, 'a']).has(1) // true
     */
    var IdSet = function(ids) {
        this.keys = new Set();
        for (var i = 0, len = ids.length; i < len; ++i) { this.add(ids[i]) }
    };
    IdSet.prototype.add = function(id) { this.keys.add(heldKey(id)) };
    IdSet.prototype.has = function(id) { return this.keys.has(heldKey(id)) };

    /**
     * #B1281 — above this number of elements, the two lists together, `mergeArray` hands two
     * plain lists to `mergeLongArrays`. Shorter ones keep the loops below.
     *
     * @constant
     * @type {number}
     * @private
     */
    var LONG_LIST = 32;

    /**
     * #B1281 — true when both lists start with an object that carries the comparison key:
     * the collections that `mergeArray` compares on that key.
     *
     * @inner
     * @private
     * @param {Array}  options       - Source array
     * @param {Array}  target        - Target array
     * @param {string} keyComparison - The key a collection is compared on
     * @returns {boolean} true for a pair of collections
     *
     * @example
     * isCollectionPair([{ id: 1 }], [{ id: 2 }], 'id') // true
     * isCollectionPair([1, 2], [{ id: 2 }], 'id')      // false
     */
    var isCollectionPair = function(options, target, keyComparison) {
        var isKeyed = function(first) {
            return ( first && typeof(first) == 'object' && typeof(first[keyComparison]) != 'undefined' ) ? true : false;
        };
        return isKeyed(options[0]) && isKeyed(target[0]);
    };

    /**
     * #B1281 — what the non-override branch of `mergeArray` does with two plain lists, reading
     * each list once: the number of copies of every value in the result, and in the part of the
     * source already read, is kept in a `Map` instead of being counted again for each element.
     * The result, its order, the identity of its elements and what is written into `target` are
     * those of the loops of `mergeArray` (`test/lib/merge-long-lists-b1281.test.js` runs both on
     * the same lists): keep the two in step.
     *
     * A `Map` matches as `===` does, but for `NaN`: each `NaN` of the target is kept, and one of
     * the source is pushed only when the result holds none (#B1091).
     *
     * @inner
     * @private
     * @param {Array}  options       - Source array
     * @param {Array}  target        - Target array (its holes are filled in place, as in `mergeArray`)
     * @param {string} keyComparison - The key a collection is compared on
     * @returns {Array} the merged list
     *
     * @example
     * mergeLongArrays([25, 25, 'b'], [25, 'a'], 'id') // [25, 'a', 25, 'b']
     */
    var mergeLongArrays = function(options, target, keyComparison) {
        var result = [], held = new Map(), read = new Map(), a = 0, k = null, x = null, y = null, key = null, isPlain = false, names = null, localKeyComparison = null;
        // the copies of a value in the result; an object is never looked up, so it is not counted
        var count = function(value, by) {
            if ( typeof(value) == 'object' && value !== null ) { return }
            var heldAs = heldKey(value);
            held.set(heldAs, ( held.get(heldAs) || 0 ) + by);
        };
        var push = function(value) {
            result.push(value);
            count(value, 1);
        };
        var put = function(index, value) {
            if ( index in result ) { count(result[index], -1) }
            result[index] = value;
            count(value, 1);
        };
        // the target's values, each once; its objects are not merged (see mergeArray)
        for (; a < target.length; ++a) {
            x = target[a];
            if ( ( typeof(x) != 'object' || !x ) && ( x !== x || !held.get(heldKey(x)) ) ) { push(x) }
        }
        for (a = 0; a < options.length; ++a) {
            x = options[a];
            names = ( typeof(x) == 'object' && x !== null && !Array.isArray(x) ) ? Object.getOwnPropertyNames(x) : null;
            localKeyComparison = ( names && names[0] ) ? names[0] : null;

            // an object of the source fills a hole of the target (#B226, #B437)
            if ( typeof(result[a]) == 'undefined' && typeof(x) == 'object' && x !== null ) {
                if ( result !== target ) {
                    result = target;
                    held.clear();
                    for (k = 0; k < target.length; ++k) {
                        if ( k in target ) { count(target[k], 1) }
                    }
                }
                if ( typeof(result[a]) == 'undefined' ) { put(a, {}) }
                if ( result[a] !== null && typeof(result[a]) == 'object' ) {
                    for (k in x) {
                        // #B446, #B849
                        if ( isUnsafeMergeKey(k) ) { continue }
                        if ( !hasOwn.call(result[a], k) ) { result[a][k] = x[k] }
                    }
                }
                continue
            }

            isPlain = ( typeof(x) != 'object' || !x );
            key     = ( isPlain ) ? heldKey(x) : null;
            // a number that the source repeats more often than the result holds it (#B436)
            if ( typeof(x) == 'number' && x === x ) {
                read.set(key, ( read.get(key) || 0 ) + 1);
                if ( held.get(key) && read.get(key) > held.get(key) ) {
                    push(x);
                    continue
                }
            }

            y = target[a];
            if (
                y != null && !/null/i.test(y) && x != null
                && typeof(y[keyComparison]) != 'undefined'
                && typeof(x[keyComparison]) != 'undefined'
                && y[keyComparison] == x[keyComparison]
            ) {
                put(a, y);
            } else if ( isPlain && !held.get(key) ) {
                push(x);
            } else if (
                y != null && !/null/i.test(y) && x != null
                && typeof(y[localKeyComparison]) != 'undefined'
                && typeof(x[localKeyComparison]) != 'undefined'
                && y[localKeyComparison] == x[localKeyComparison]
            ) {
                put(a, y);
            }
        }
        return result;
    };

    /**
     * Merge two arrays. Will not merge function items: this is normal.
     * Merging plain arrays is OK, merging collections is still experimental.
     *
     * `null` elements are VALUES and are preserved (#B226): `typeof null ==
     * 'object'`, so the object-exclusion guards below each carry an explicit
     * null exception — without it a no-override merge silently dropped `null`
     * from arrays (while `''` / `false` / `0` survived), which stripped the
     * first slot of positional argument arrays such as the documented
     * validator rule `"setFlash": [null, "message"]` on the client-side
     * rules path.
     *
     * An OBJECT element of `options` fills a HOLE of `target` (an index the
     * target lacks) by copying the keys the slot lacks — ownership is tested
     * through the built-in `hasOwnProperty`, which an own key of that name
     * cannot shadow (#B849); an occupied index — an existing
     * object, a primitive or `null` — is never written into. That guard is
     * #B437: the hole test runs on the deduped rebuild, whose indexes shift
     * against a target carrying duplicate primitives, so the key write used to
     * reach a string or null and throw, killing the whole merge.
     *
     * Primitive elements form an ordered union — the target's first, then every
     * source element the result lacks. A `number` the source carries more often
     * than the result so far is pushed again, up to the source's count (#B436):
     * the comparison is by COUNT, so a number already present at another index
     * is never duplicated and merging the same source twice is a no-op. `NaN`,
     * which `indexOf` never finds, is present once the result holds a `NaN`, and
     * it is never topped up (#B1091).
     *
     * @inner
     * @private
     * @param {Array} options  - Source array (merged INTO target)
     * @param {Array} target   - Target array (wins on conflicts unless `override`)
     * @param {boolean} override - `true` lets `options` win / replace
     * @returns {Array|undefined} the merged array
     */
    var mergeArray = function(options, target, override) {
        newTarget = [];

        var newTargetIds = []
            , keyComparison = browse.getKeyComparison()
            , a             = null
            , aLen          = null
            , i             = 0
        ;

        if (/^true$/i.test(override)) {
            // if collection, comparison will be done uppon the `id` attribute by default unless you call .setKeyComparison('someField')
            if (
                typeof(options[0]) == 'object'
                && options[0] != null
                && typeof(options[0][keyComparison]) != 'undefined'
                && typeof(target[0]) == 'object'
                // #B443 - typeof passes for a null first element; mirror the
                // options-side check two lines above or the next line dereferences it
                && target[0] != null
                && typeof(target[0][keyComparison]) != 'undefined'
            ) {

                newTarget =  (Array.isArray(target)) ? Array.from(target) : JSON.clone(target);
                for (var nt = 0, ntLen = newTarget.length; nt < ntLen; ++nt) {
                    // #B443 - a null (or hole) at a later index has no key to contribute
                    if (newTarget[nt] == null) { continue; }
                    newTargetIds.push(newTarget[nt][keyComparison]);
                }
                // #B1078 — the ids in a Set for the membership tests below (NaN is never found, as with indexOf)
                var newTargetIdSet = new IdSet(newTargetIds);

                var _options    = JSON.clone(options);
                var index       = 0;
                a = 0;
                aLen = _options.length;
                for (var n = next || 0, nLen = target.length; n < nLen; ++n) {

                    // #B443 - a null target element has no key: it can match nothing,
                    // so it neither blocks nor contributes; skip the comparison slot
                    if (target[n] == null) { continue; }

                    // if (newTargetIds.indexOf(target[n][keyComparison]) == -1) {
                    //     newTargetIds.push(target[n][keyComparison]);

                    //     //newTarget.push(target[n]);
                    //     //++index;
                    // }

                    label:
                    for (a = a || 0; a < aLen; ++a) {

                        // #B443 - same disposition for a null source element: no key,
                        // nothing to push, advance the cursor past it
                        if (_options[a] == null) { continue; }

                        if (_options[a][keyComparison] === target[n][keyComparison] ) {

                            // was: if (newTargetIds.indexOf(_options[a][keyComparison]) > -1) {
                            if ( _options[a][keyComparison] === _options[a][keyComparison] && newTargetIdSet.has(_options[a][keyComparison]) ) {

                                newTarget[index] = _options[a];
                                ++index;

                            // was: } else if (newTargetIds.indexOf(_options[a][keyComparison]) == -1) {
                            } else if ( _options[a][keyComparison] !== _options[a][keyComparison] || !newTargetIdSet.has(_options[a][keyComparison]) ) {

                                newTargetIds.push(_options[a][keyComparison]);
                                newTargetIdSet.add(_options[a][keyComparison]);
                                //newTarget.push(_options[a]);
                                newTarget[index] = _options[a];
                                ++index;
                            }

                            break label;

                        // was: } else if (newTargetIds.indexOf(_options[a][keyComparison]) == -1) {
                        } else if ( _options[a][keyComparison] !== _options[a][keyComparison] || !newTargetIdSet.has(_options[a][keyComparison]) ) {

                            newTargetIds.push(_options[a][keyComparison]);
                            newTargetIdSet.add(_options[a][keyComparison]);
                            newTarget.push(_options[a]);
                        }
                    } // EO For
                }

                newTargetIds = [];

                return newTarget;

            } else { // normal case `arrays` or merging from a blank collection
                if (
                    Array.isArray(options) && options.length == 0
                    ||
                    typeof(options) == 'undefined'
                ) {
                    // means that we are trying to replace with an empty array/collection
                    // this does not make any sense, so we just return the target as if the merge had no effect
                    // DO NOT CHANGE THIS, it affects gina merging config
                    if ( /^true$/i.test(override) ) {
                        return options
                    }
                    return target;
                }
                return options;
            }
        }

        if ( options.length == 0 &&  target.length > 0 ) {
            newTarget = target;
            return newTarget;
        }

        if ( target.length == 0 && options.length > 0) {
            a = 0;
            for (; a < options.length; ++a ) {
                target.push(options[a]);
            }
        }

        // #B1281 — two plain lists that are long together are merged by reading each one once; a pair
        // of collections is rebuilt from the target below, so it needs no list of its values here
        // was: if (newTarget.length == 0 && target.length > 0) {
        var isCollection = isCollectionPair(options, target, keyComparison);
        if ( !isCollection && target.length > 0 && options.length + target.length > LONG_LIST ) {
            newTarget = mergeLongArrays(options, target, keyComparison);
            return newTarget;
        }
        if (!isCollection && newTarget.length == 0 && target.length > 0) {
            // ok, but don't merge objects
            a = 0;
            for (; a < target.length; ++a ) {
                // #B226 — typeof null == 'object': a null element is a value
                // (e.g. the first slot of a positional rule-argument array),
                // not a collection item to exclude; this rebuild dropped it
                // while '' / false / 0 survived
                // was: if ( typeof(target[a]) != 'object' && newTarget.indexOf(target[a]) == -1 ) {
                if ( ( typeof(target[a]) != 'object' || target[a] === null ) && newTarget.indexOf(target[a]) == -1 ) {
                    newTarget.push(target[a]);
                }
            }
        }

        if ( target.length > 0 ) {

            // if collection, comparison will be done uppon the `id` attribute
            if (
                typeof(options[0]) != 'undefined'
                && typeof (options[0]) == 'object'
                && options[0] != null
                && typeof(options[0][keyComparison]) != 'undefined'
                && typeof(target[0]) == 'object'
                // #B443 - typeof passes for a null first element; mirror the
                // options-side check two lines above or the next line dereferences it
                && target[0] != null
                && typeof(target[0][keyComparison]) != 'undefined'
            ) {

                newTarget       = (Array.isArray(target)) ? Array.from(target) : JSON.clone(target);
                // #B1078 — nothing in `options` can be pushed: skip the clone and the loop
                if ( collectionAddsNothing(options, newTarget, keyComparison) ) {
                    return newTarget;
                }
                var _options    = JSON.clone(options);
                var next        = null;

                i = 0;
                a = 0; aLen = newTarget.length;
                for (; a < aLen; ++a) {
                    // #B443 - a null (or hole) at a later index has no key to contribute
                    if (newTarget[a] == null) { continue; }
                    newTargetIds.push(newTarget[a][keyComparison]);
                }
                // #B1078 — the ids in a Set, for the membership test below. `indexOf` never
                // finds NaN (NaN !== NaN): the test skips the Set for it, as before.
                var newTargetIdSet = new IdSet(newTargetIds);
                a = 0;
                for (; a < aLen; ++a) {

                    // #B443 - a null slot on the rebuilt target has no key; both arms
                    // of the comparison below dereference it
                    if (newTarget[a] == null) { continue; }

                    end:
                        for (var n = next || 0, nLen = _options.length; n < nLen; ++n) {

                            if (
                                _options[n] != null && typeof(_options[n][keyComparison]) != 'undefined' && _options[n][keyComparison] !== newTarget[a][keyComparison]

                            ) {

                                // was: if ( newTargetIds.indexOf(_options[n][keyComparison]) == -1 ) {
                                if ( _options[n][keyComparison] !== _options[n][keyComparison] || !newTargetIdSet.has(_options[n][keyComparison]) ) {
                                    newTarget.push(_options[n]);
                                    newTargetIds.push(_options[n][keyComparison]);
                                    newTargetIdSet.add(_options[n][keyComparison]);

                                    next = n+1;

                                    if (aLen < nLen)
                                        ++aLen;

                                    break end;
                                }
                                // #B1284 — the result holds this key already: the element can never be
                                // pushed nor end a scan, so no later scan starts from it again
                                next = n+1;

                            } else if( _options[n] != null && typeof(_options[n][keyComparison]) != 'undefined' && _options[n][keyComparison] === newTarget[a][keyComparison] ) {

                                next = n+1;

                                //break end;

                            } else {
                                break end;
                            }
                        }


                }

                return newTarget;


            }
            // normal case `arrays`
            else {
                a = 0;
                // in case there is no keyComparison in options[*].props
                var localKeyComparison = null, ownPropertyNames = null;
                for (; a < options.length; ++a ) {
                    ownPropertyNames = null;
                    if (typeof(options) != 'undefined' && typeof(options[a]) == 'object' && !Array.isArray(options[a]) && options[a] != null ) {
                        ownPropertyNames = Object.getOwnPropertyNames(options[a])
                    }
                    if ( typeof(ownPropertyNames) != 'undefined' && ownPropertyNames != null) {
                        ownPropertyNames = ownPropertyNames[0] || null
                    }
                    // localKeyComparison = (typeof(options) != 'undefined' && typeof(options[a]) == 'object' && !Array.isArray(options[a]) ) ? ownPropertyNames : null;
                    localKeyComparison = ownPropertyNames;
                    if ( target.indexOf(options[a]) > -1 && override) {
                        target.splice(target.indexOf(options[a]), 1, options[a])
                    // #B226 — a null source element must not enter the index-merge:
                    // `for (var k in null)` is a no-op, so null used to surface as
                    // `{}` here; let it fall through to the primitive push below
                    // was: } else if ( typeof(newTarget[a]) == 'undefined' && typeof(options[a]) == 'object' ) {
                    } else if ( typeof(newTarget[a]) == 'undefined' && typeof(options[a]) == 'object' && options[a] != null ) {
                        // merge using index
                        newTarget = target;

                        if (typeof (newTarget[a]) == 'undefined')
                            newTarget[a] = {};

                        // #B437 — the hole test above ran on the DEDUPED rebuild; after
                        // the rebind `newTarget = target` the same index can hold a
                        // primitive or null on the real target (a target carrying
                        // duplicate primitives is SHORTER once deduped), and writing
                        // keys into a string / null threw a TypeError that killed the
                        // whole merge. An occupied slot is not a hole: skip it, as the
                        // chain below already does for an object at an occupied index.
                        if (newTarget[a] !== null && typeof(newTarget[a]) == 'object') {
                            for (let k in options[a]) {
                                // #B446
                                if ( isUnsafeMergeKey(k) ) { continue }

                                // #B849 — the own-key test goes through the built-in, which no own key
                                // can shadow: an element whose own `hasOwnProperty` is data (a PUT body
                                // `list[0][hasOwnProperty]=1&list[0][b]=2`) threw « newTarget[a].hasOwnProperty
                                // is not a function » on the next key, and on the first key when the
                                // element IS the source object (pushed by reference above), so the
                                // whole request answered 500.
                                // was: if (!newTarget[a].hasOwnProperty(k)) {
                                if (!Object.prototype.hasOwnProperty.call(newTarget[a], k)) {
                                    newTarget[a][k] = options[a][k]
                                }
                            }
                        }

                    } else {
                        // fixing a = [25]; b = [25,25];
                        // result must be [25,25]
                        if (
                            !override
                            && newTarget.indexOf(options[a]) > -1
                            && /number/i.test( typeof(options[a]) )
                            // ok but not if @ same position
                            //&& options[a] !== newTarget[a]
                        ) {
                            // #B436 — top up by COUNT, never by index. The source may carry a
                            // repeated number the target has fewer copies of (a = [25];
                            // b = [25,25] must give [25,25]), but the old test compared POSITIONS,
                            // so a number already present at a different index was pushed again
                            // ([9,1] + [1] gave [9,1,1]) and the merge was not idempotent — the
                            // second pass a nested level used to take doubled every number.
                            // was: if (options[a] !== newTarget[a]) { newTarget.push(options[a]); continue }
                            var _seenInSource = 0, _seenInTarget = 0, _o = 0;
                            for (; _o <= a; ++_o) { if (options[_o] === options[a]) ++_seenInSource; }
                            for (_o = 0; _o < newTarget.length; ++_o) { if (newTarget[_o] === options[a]) ++_seenInTarget; }
                            if (_seenInSource > _seenInTarget) {
                                newTarget.push(options[a]);
                                continue
                            }
                        }

                        // Collection with keyComparison
                        if (
                            typeof (target[a]) != 'undefined'
                            && !/null/i.test(target[a])
                            && typeof (target[a][keyComparison]) != 'undefined'
                            && typeof (options[a]) != 'undefined'
                            && options[a] != null
                            && typeof (options[a][keyComparison]) != 'undefined'
                            && target[a][keyComparison] == options[a][keyComparison]
                        ) {
                            if (override)
                                newTarget[a] = options[a]
                            else
                               newTarget[a] = target[a]
                        }
                        // array with string key
                        // #B226 — same typeof-null exception as the rebuild above
                        // was: else if (newTarget.indexOf(options[a]) == -1 && typeof(options[a]) != 'object') {
                        // #B1091 — `indexOf` never finds `NaN`, so a `NaN` the result already held was
                        // pushed again: `[1, NaN]` + `[NaN, 2]` gave `[1, NaN, NaN, 2]`. On the createMode pass,
                        // once the index-merge branch above has rebound `newTarget` to the array this loop
                        // walks, each such push lengthened that array, and the merge never returned. For
                        // `NaN` only, the push now also asks whether the result holds a `NaN` already
                        // (ES5, for the browser bundle); every other value takes the test it took before.
                        // was: else if (newTarget.indexOf(options[a]) == -1 && ( typeof(options[a]) != 'object' || options[a] === null ))
                        else if (newTarget.indexOf(options[a]) == -1 && ( typeof(options[a]) != 'object' || options[a] === null ) && ( options[a] === options[a] || !newTarget.some(isNaNElement) )) {
                            newTarget.push(options[a]);
                        }
                        // collection without keyComparison
                        else if (
                            typeof (target[a]) != 'undefined'
                            && !/null/i.test(target[a])
                            && typeof (target[a][localKeyComparison]) != 'undefined'
                            && typeof (options[a]) != 'undefined'
                            && options[a] != null
                            && typeof (options[a][localKeyComparison]) != 'undefined'
                            && target[a][localKeyComparison] == options[a][localKeyComparison]
                        ) {
                            if (override)
                                newTarget[a] = options[a]
                            else
                               newTarget[a] = target[a]
                        }
                    }
                }
            }


        }

        if ( newTarget.length > 0 && target.length > 0 || newTarget.length == 0 && target.length == 0  ) {
            return newTarget
        }
    }
    mergeArray.prototype.setKeyComparison = function(keyComparison) {
        this.keyComparison = keyComparison
    }


    /**
     * Check if object before merging.
     * */
    var isObject = function (obj) {
        if (
            !obj
            || {}.toString.call(obj) !== '[object Object]'
            || obj.nodeType
            || obj.setInterval
        ) {
            return false
        }

        var hasOwn              = {}.hasOwnProperty;
        var hasOwnConstructor   = hasOwn.call(obj, 'constructor');
        // #B450 — compute lazily, restoring the original short-circuit. An OWN
        // `constructor` key (the shape JSON.parse yields for
        // `{"constructor": <primitive|null|{}|[]>}`) shadows
        // Object.prototype.constructor, so the eager read
        // `obj.constructor.prototype` was undefined (or threw outright for null)
        // and `hasOwn.call(undefined, ...)` crashed the whole merge —
        // request-reachable, since PUT bodies reach merge as the source. When the
        // object HAS an own constructor the rejection branch below cannot fire,
        // so the value is never needed; when it lacks one, guard the `.prototype`
        // read. A 24-shape differential sweep pins identical answers on every
        // input the old form did not crash on (test/lib/merge-b450.test.js).
        // was: var hasMethodPrototyped = ( typeof(obj.constructor) != 'undefined' ) ? hasOwn.call(obj.constructor.prototype, 'isPrototypeOf') : false;
        var hasMethodPrototyped = false;
        if ( !hasOwnConstructor && typeof(obj.constructor) != 'undefined' ) {
            hasMethodPrototyped = ( obj.constructor.prototype ) ? hasOwn.call(obj.constructor.prototype, 'isPrototypeOf') : false;
        }


        if (
            obj.constructor && !hasOwnConstructor && !hasMethodPrototyped
        ) {
            return false
        }

        //Own properties are enumerated firstly, so to speed up,
        //if last one is own, then all properties are own.
        var key;
        return key === undefined || hasOwn.call(obj, key)
    }

    browse.setKeyComparison = function(keyComparison) {

        mergeArray.keyComparison = keyComparison;

        return browse
    }

    browse.getKeyComparison = function() {

        var keyComparison = mergeArray.keyComparison || 'id';

        // reset for the next merge
        mergeArray.keyComparison = 'id';

        return keyComparison
    }

    // // clone target & source to prevent mutations from the originals
    // if (!browse.originalValueshasBeenCached) {
    //     for (let a = 0, aLen = arguments.length; a < aLen; a++) {
    //         if ( typeof(arguments[a]) == 'object' && Array.isArray(arguments[a])) {
    //             arguments[a] = arguments[a].slice();
    //         } else if ( typeof(arguments[a]) == 'object' ) {
    //             arguments[a] = JSON.clone(arguments[a]);
    //         }
    //     }
    //     browse.originalValueshasBeenCached = true;
    // }

    return browse
}

if ( ( typeof(module) !== 'undefined' ) && module.exports ) {
    // for unit tests
    if ( typeof(JSON.clone) == 'undefined' ) {
        // #M22 — direct require of the clone primitive instead of helpers/index.js's for-loop loader (which transitively requires lib/logger and returns a partial merge under circular load)
        JSON.clone = require(__dirname + '/../../../../../utils/prototypes.json_clone');
    }
    // Publish as node.js module
    module.exports = Merge()
} else if ( typeof(define) === 'function' && define.amd) {
    // Publish as AMD module
    define( function() { return Merge() })
}