/**
 * JSON.clone
 * Deep copy of a plain object or of an array. At any depth, a value of another class (a Date, a RegExp, a
 * Buffer, an Error, a class instance, an object without a prototype) is not copied: the copy holds the same
 * object. The class is the function that the prototype names, so a field named `constructor` is data like
 * any other. The copy of an array is an array; any other copy is a plain object, with own keys only.
 * An own key named `__proto__` is left out of the copy, and an own `undefined` becomes `null`, with a
 * warning in the log. An object that refers to itself cannot be copied: the call throws a RangeError.
 *
 * This is the one server implementation: `gina/utils/prototypes.js` and
 * `gina/framework/version/helpers/prototypes.js` both require it. Changes made
 * here must be reflected in the browser copy:
 *  - gina/framework/version/core/asset/plugin/src/vendor/gina/utils/polyfill.js
 *
 * @param {object} source
 * @param {object} [target]
 *
 * @returns {object} cloned JSON object
 *
 * @example
 * var conf = { a: { b: 1 }, constructor: 'x' }, copy = JSON.clone(conf);
 * copy.a.b = 2;        // conf.a.b is still 1
 * copy.constructor     // 'x'
 **/
function JSONClone(source, target) {
    if (source == null || typeof source != 'object') return source;
    // #B1278 — the class is read from the prototype: `source.constructor` read an own field of that
    // name first, so a plain object holding one was taken for a class instance and returned as it is.
    // Only a function names a class. Anything else found under that name is data, also on the prototype:
    // `Object.assign()` gives its target the prototype that an own `__proto__` key of the source holds.
    // `Object.prototype` is copied too: a copy is never that shared object.
    // was: if (source.constructor != Object && source.constructor != Array) return source;
    // (a block that rebuilt a Date, a RegExp, a Function, a String, a Number or a Boolean stood here:
    // the line above it had already returned all six as they are)
    var proto = Object.getPrototypeOf(source), ctor = (proto) ? proto.constructor : undefined;
    if ( source === Object.prototype || ( typeof(ctor) != 'function' && typeof(ctor) != 'undefined' ) ) { ctor = Object }
    if (ctor !== Object && ctor !== Array) return source;

    // was: target = target || new source.constructor();
    target = target || ( Array.isArray(source) ? [] : {} );

    // #P39 — a dead sibling allocation was removed here: a per-recursion-level
    // key array was built and never read, feeding the GC one throwaway array
    // per cloned node (measured at ~50% of render CPU being spent in this
    // function, every allocation in the hot loop counts).
    var i               = 0
        , srcObjProps   = Object.getOwnPropertyNames(source)
        , len           = srcObjProps.length || 0
        , warn          = null
    ;

    while (i<len) {
        let key = srcObjProps[i];
        // #B1278 — an own `__proto__` key (JSON.parse makes one) is left out: written on the copy, it
        // would set the prototype of the copy instead of a field.
        if (key == 'undefined' || key == '__proto__') {
            i++;
            continue;
        }
        if (source[key] === undefined) {
            let warnStr = '';
            warn = new Error('JSON.clone(...) possible error detected: source['+key+'] is undefined !! Key `'+ key +'` should not be left `undefined`. Assigning to `null`');
            warn.stack = warn.stack.replace(/^Error\:\s+/g, '');
            if ( typeof(warn.message) != 'undefined' ) {
                warn.message = warn.message.replace(/^Error\:\s+/g, '');
                warnStr += warn.message +'\n';
            }

            warnStr += warn.stack;
            console.warn(warnStr);

            warn        = null;
            warnStr     = null;
            target[key] = null
        } else {
            // try {

                // if (key == 'contexts') {
                // // if ( typeof(target[key]) == 'undefined' && target[key] != 'null' && typeof(source[key]) == 'object' && !Array.isArray(source[key]) && typeof(source[key]) != 'object' &&  !/\[native code\]/.test(source[key].constructor) ) {
                //     console.log('Kyeyyyyy ', key);

                //     target[key] = {}.toString.call(source[key]);
                //     // target[key] = {};
                //     i++;
                //     continue;
                // }


                // #B849 — fill when the target has no OWN value for the key: `typeof(target[key])`
                // reads through the prototype chain, so a fresh `{}` target "had" `toString`,
                // `valueOf`, `hasOwnProperty` (and gina's installed `count`), and the inherited
                // function was written back as an own key over the source's value (the #B845
                // shape, in the cloner). The old test stays as the first operand, so every fill
                // that happened before still happens.
                // was: target[key] = (typeof(target[key]) == 'undefined' ) ? JSONClone(source[key], null) : target[key];
                target[key] = ( typeof(target[key]) == 'undefined' || !Object.prototype.hasOwnProperty.call(target, key) ) ? JSONClone(source[key], null) : target[key];
            // } catch (jsonErr) {
            //     // warn = new Error('JSON.clone(...) Exception detected @ source['+key+']\nKey: '+ key +'\nType: '+ (typeof(source[key])) + '\nisArray ? '+ Array.isArray(source[key]) +'\n');
            //     // warn.stack = warn.stack.replace(/^Error\:\s+/g, '');
            //     // if ( typeof(warn.message) != 'undefined' ) {
            //     //     warn.message = warn.message.replace(/^Error\:\s+/g, '');
            //     // }
            //     // console.warn(warn);
            //     // console.warn('key: '+ key, '\nvalue: ', source[key], jsonErr);

            //     console.warn('JSON.clone(...) Complex Object Exception detected @ source['+key+']\nConstructor: '+ source.constructor +'\nKey: '+ key +'\nType: '+ (typeof(source[key])) + '\nisArray ? '+ Array.isArray(source[key]) +'\nTarget[key]: '+ target[key] +'\n'+jsonErr.stack);
            //     // Break to avoid memory leak
            //     break;

            //     // throw new Error('JSON.clone(...) Complex Object Exception detected @ source['+key+']\nKey: '+ key +'\nType: '+ (typeof(source[key])) + '\nisArray ? '+ Array.isArray(source[key]) +'\n'+jsonErr.stack)

            //     // throw jsonErr;
            // }

        }

        i++;
    }
    i = null; len = null;

    return target;
}


// WHY NOT USE SOMETHING ELSE ?
// Could have been fine, but not working when you have references pointing to another object
// return Object.assign({}, source);
// var JSONClone = function(source, target) {
//     return Object.assign(target||{}, source);
// };

// Performences issue
//return JSON.parse(JSON.stringify(source));
// var JSONClone = function(source) {
//     return JSON.parse(JSON.stringify(source));
// };

if ((typeof (module) !== 'undefined') && module.exports) {
    // Publish as node.js module
    module.exports = JSONClone
} else if (typeof (define) === 'function' && define.amd) {
    // Publish as AMD module
    return JSONClone
}