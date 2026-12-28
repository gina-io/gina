/**
 * ValidatorPlugin
 *
 * Dependencies:
 *  - lib/form-validator
 *  - lib/merge
 *  - utils/events
 *  - utils/data
 *  - lib/uuid
 *
 * Additional helpers for the backend are located in framwework/v{version}/helpers/plugins/validator-*.js
 *
 *  At Form Level
 *      - data-gina-form-live-check-enabled
 *      - data-gina-form-required-before-submit
 *
 * @param {object} rule
 * @param {object} [ data ] // from request
 * @param {string} [ formId ]
 * @param {string} [ culture ] // #i18n — per-request culture (e.g. "fr_FR"). On the
 *      server (`!isGFFCtx`) form-body path it is threaded to FormValidator so built-in
 *      rule labels resolve from the bundle catalog's `_validator.<rule>` namespace.
 *      The routing-mode call (`new Validator('routing', _data, null, _rule)`) lands its
 *      inert rule object in this slot; the overlay's `typeof culture === 'string'` guard
 *      ignores non-strings, and route-matching runs before culture negotiation, so
 *      routing-requirement labels stay English by design.
 * */
function ValidatorPlugin(rules, data, formId, culture) {

    this.plugin = 'validator';

    /**
     * validator event handler - isGFFCtx only
     * */
    var events      = [
        'init', // form or popin init
        'ready',
        'registered',
        'success',
        'error',
        'beforeswap', // #gh76 slice 2 — cancelable, before a form answer is swapped into its target
        'afterswap', // #gh76 slice 2 — after the swap and the region binding
        'oobbeforeswap', // #gh76 slice 3 — per out-of-band element, cancelable
        'oobafterswap', // #gh76 slice 3 — per out-of-band element, after its region binding
        'progress',
        'uploadProgress', // #R8 — upload (client-to-server) wire progress for staged uploads
        'abort', // #gh76 slice 4 — a request superseded by `data-gina-form-sync`
        'submit',
        'reset',
        'change',
        'changed',
        'keydown', // for autocomplete
        'keyup', // for autocomplete
        'focusout',
        'focusin',
        'validate', // for form livecheck (validation)
        'validated', // for form livecheck (validation)
        'destroy',
        'asyncCompleted'
    ];

    // See: https://developer.mozilla.org/fr/docs/Web/HTML/Element/Input
    var allowedLiveInputTypes = [
        'radio',
        'checkbox',

        'text',
        'hidden',
        'password',
        'number', // not supporting float
        'date',
        'email',
        // extended types
        'search',
        'color',
        'tel',
        'range',
        'time',
        'datetime-local',
        'datetime', // deprecated
        'month',
        'week',
        'url'
    ];

    /** imports */
    var isGFFCtx        = ( ( typeof(module) !== 'undefined' ) && module.exports ) ? false : true;
    var envIsDev        = null;
    if (isGFFCtx) {
        require('utils/events');
        registerEvents(this.plugin, events);

        require('utils/dom');
        require('utils/effects');
        require('utils/data');

        envIsDev = gina.config.envIsDev;
    } else {
        envIsDev   = (/^true$/i.test(process.env.NODE_ENV_IS_DEV)) ? true : false;
        if (envIsDev) {
            delete require.cache[require.resolve('./form-validator')];
            delete require.cache[require.resolve('../../../../../helpers/data')];
        }

        require('../../../../../helpers/data');
    }

    var uuid            = (isGFFCtx) ? require('lib/uuid') : require('../../../../../lib/uuid');
    var merge           = (isGFFCtx) ? require('lib/merge') : require('../../../../../lib/merge');
    var inherits        = (isGFFCtx) ? require('lib/inherits') : require('../../../../../lib/inherits');
    var FormValidator   = (isGFFCtx) ? require('lib/form-validator') : require('./form-validator');
    //var Collection      = (isGFFCtx) ? require('lib/collection') : require('../../../../../lib/collection');
    var routing         = (isGFFCtx) ? require('lib/routing') : require('../../../../../lib/routing');
    var loadingState    = (isGFFCtx) ? require('lib/loading-state') : require('../../../../../lib/loading-state');


    /** definitions */
    var instance    = {
        'id'                : 'validator-' + uuid(),

        'plugin'            : this.plugin,
        'on'                : (isGFFCtx) ? on : null,
        'eventData'         : {},
        'target'            : (isGFFCtx) ? document : null, // by default
        'errors'            : {},
        'initialized'       : false,
        'isReady'           : false,
        'rules'             : {},
        '$forms'            : {},
        'getFormById'       : null,
        'validateFormById'  : null,
        'setOptions'        : null,
        'resetErrorsDisplay': null,
        'resetFields'       : null,
        'setErrorLabels'    : null,
        '_errorLabelsByCulture' : {}
    };

    // validator proto
    var $validator      = { // isGFFCtx only
        'id'                    : null, // form id

        'plugin'                : this.plugin,
        'on'                    : (isGFFCtx) ? on : null,
        'eventData'             : {},
        'target'                : (isGFFCtx) ? document : null, // by default
        'cachedErrors'          : {},
        'lastFocused'           : (isGFFCtx) ? [] : null,
        'binded'                : false,
        'unbinded'              : false,
        'withUserBindings'      : false,
        'rules'                 : {},
        'setOptions'            : null,
        'send'                  : null,
        'isValidating'          : null,
        'isSubmitting'          : null,
        'submit'                : null,
        'destroy'               : null,
        'resetErrorsDisplay'    : null,
        'resetFields'           : null
    };
    /**@js_externs local*/
    var local = {
        'rules': {}
    };

    var keyboardMapping = {};

    /**
     * XML Request - isGFFCtx only
     * */
    // #B175: no module-scope XHR anymore — send() creates a fresh LOCAL XHR
    // per submit (see send()). The shared instance was the stale-handler
    // replay vector: re-open()ing it fired the previous submit's handler.
    // was: var xhr         = null;
    var xhrOptions  = {
        'url'               : '',
        'method'            : 'GET',
        'isSynchrone'       : false,
        'withCredentials'   : false,
        'withRateLimit'     : true,
        'headers'           : {
            // to upload, use `multipart/form-data` for `enctype`
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            // cross domain is enabled by default, but you need to setup `Access-Control-Allow-Origin`
            'X-Requested-With': 'XMLHttpRequest' // in case of cross domain origin
        }
    };

    /**
     * #CSRF2 follow-up — read the gina-csrf-token cookie set by the Csrf plugin.
     *
     * Pure, dependency-free parser for `document.cookie`. Returns the token
     * value (URL-decoded) or null when the cookie is absent. Browser-only
     * (isGFFCtx); when running outside a browser document, returns null.
     *
     * Default cookie name is 'gina-csrf-token' matching the Csrf plugin
     * settings.json default. The matching X-Gina-CSRF-Token header is
     * injected on mutating methods (POST/PUT/PATCH/DELETE) before xhr.send().
     *
     * No eval / Function / regex on user-controlled segments — name and
     * value are compared as plain strings via indexOf + slice only.
     *
     * @returns {string|null}
     * */
    var readCsrfCookie = function () {
        var name = 'gina-csrf-token';
        if ( typeof(document) === 'undefined' || !document || typeof(document.cookie) !== 'string' ) {
            return null;
        }
        var raw = document.cookie || '';
        if (!raw) {
            return null;
        }
        var parts = raw.split(';');
        for (var i = 0, len = parts.length; i < len; ++i) {
            var part = parts[i];
            // strip leading whitespace without regex
            while (part.charAt(0) === ' ' || part.charAt(0) === '\t') {
                part = part.slice(1);
            }
            var eq = part.indexOf('=');
            if (eq < 0) {
                continue;
            }
            var key = part.slice(0, eq);
            if (key !== name) {
                continue;
            }
            var val = part.slice(eq + 1);
            try {
                return decodeURIComponent(val);
            } catch (e) {
                return val;
            }
        }
        return null;
    };

    /**
     * #CSRF2 follow-up — true for HTTP methods that mutate state.
     *
     * GET, HEAD, OPTIONS are CSRF-safe by spec (they MUST NOT carry side
     * effects). All other methods (POST, PUT, PATCH, DELETE, ...) require
     * the X-Gina-CSRF-Token header.
     *
     * @param {string} method
     * @returns {boolean}
     * */
    var isMutatingMethod = function (method) {
        if ( typeof(method) !== 'string' || !method ) {
            return false;
        }
        var m = method.toUpperCase();
        return (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS');
    };

    /**
     * backend definitions
     * */
    var setCustomRules = function (customRules) {
        // parsing rules
        if ( typeof(customRule) != 'undefined' ) {
            try {
                parseRules(customRule, '');
                customRule = checkForRulesImports(customRule);
            } catch (err) {
                throw err
            }
        }
    }

    var backendProto = {
        'setCustomRules': setCustomRules
    };

    /**
     * backendIsPlainObject — plain-data-object test for the #B241 alias walk.
     * Arrays, Date instances and null are LEAF VALUES on the server form-body
     * path (a rule addresses the array/date itself), never containers to
     * descend into.
     *
     * @inner
     * @private
     * @param {*} value
     * @returns {boolean} true for a non-null, non-array, non-Date object
     */
    var backendIsPlainObject = function (value) {
        return (
            value !== null
            && typeof(value) == 'object'
            && !Array.isArray(value)
            && !(value instanceof Date)
        )
    };

    /**
     * backendAliasAugment — #B241: synthesize dotted-canon field entries
     * ALONGSIDE the raw posted keys so the per-field rule lookup can join.
     *
     * `parseRules` canonicalizes every rule key to a dotted path (a bracket
     * key `a[b]` becomes `a.b`, a nested rule tree flattens to its dotted
     * leaves) while the fields map keeps the RAW posted keys — so a rule
     * authored on a bracket key, or as a nested tree, never joined on this
     * path and the field was skipped with no warn (fail-open, check AND
     * drop directives alike). Both production wire shapes were affected:
     * flat bracket keys (the client posts the engine's name-keyed data as
     * JSON, which the server parses verbatim) and nested objects (the
     * multipart and urlencoded parsers expand bracket names).
     *
     * The originals are deliberately KEPT in the map: dollar-token
     * substitution reads the raw keys, so cross-field references to
     * bracket-named peers keep resolving exactly as before, and an all-flat
     * payload synthesizes nothing (identity). An alias is only added when
     * its key is still free, so a caller that already posts the dotted form
     * keeps its own entry untouched. A key named `__proto__`, or a bracket key
     * with a segment of that name, gets no alias (#B1285): it is not a field.
     * A field more than 64 levels below its root gets none either (#B1307), the
     * limit that a field name has (#B1300), nor one under a dotted name of more than
     * 1,024 characters, because each alias holds that name: no rule reaches it.
     *
     * @inner
     * @private
     * @param {object} fields - the fields map to augment IN PLACE
     * @param {object} data - the raw posted payload (never mutated)
     * @returns {object} aliases - { count: number, map: { alias: meta } }
     *   where meta is { kind: 'bracket', original } or
     *   { kind: 'nested', rootKey, path }
     */
    var backendAliasAugment = function (fields, data) {
        // #B1285 — no prototype: a field name is looked up in this map
        var aliases = { count: 0, map: Object.create(null) };
        var addNestedLeafAliases = function (rootKey, base, obj, pathSoFar) {
            // #B1307 — 65 segments at most, the limit of a field name (#B1300), and a name that a rule can hold
            if ( pathSoFar.length > 64 || base.length > 1024 ) { return }
            for (var subKey in obj) {
                // #B1285 — `__proto__` is never a field name
                if ( subKey === '__proto__' ) { continue }
                var aliasPath = pathSoFar.concat(subKey);
                var subAlias = base + '.' + subKey;
                if ( backendIsPlainObject(obj[subKey]) ) {
                    addNestedLeafAliases(rootKey, subAlias, obj[subKey], aliasPath);
                } else if ( typeof(fields[subAlias]) == 'undefined' ) {
                    fields[subAlias] = obj[subKey];
                    aliases.map[subAlias] = { kind: 'nested', rootKey: rootKey, path: aliasPath };
                    ++aliases.count;
                }
            }
        };
        var key = null, alias = null;
        for (key in data) {
            // #B1285 — `__proto__` is never a field name, nor a segment of one
            if ( key.replace(/\]/g, '').split(/\[/g).indexOf('__proto__') > -1 ) { continue }
            if ( /\[/.test(key) ) {
                alias = key.replace(/\[/g, '.').replace(/\]/g, '');
                if ( typeof(fields[alias]) == 'undefined' ) {
                    fields[alias] = data[key];
                    aliases.map[alias] = { kind: 'bracket', original: key };
                    ++aliases.count;
                }
            } else if ( backendIsPlainObject(data[key]) ) {
                addNestedLeafAliases(key, key, data[key], [key]);
            }
        }
        return aliases;
    };

    /**
     * backendAliasToBracketName — rebuild the client's DOM-name addressing
     * from a nested alias path (['account','username'] -> account[username]),
     * so restored error keys match what the browser side renders against.
     *
     * @inner
     * @private
     * @param {string} rootKey
     * @param {array} pathArr - path segments, rootKey first
     * @returns {string} the bracket-notation field name
     */
    var backendAliasToBracketName = function (rootKey, pathArr) {
        var out = rootKey;
        for (var i = 1, len = pathArr.length; i < len; ++i) {
            out += '[' + pathArr[i] + ']';
        }
        return out;
    };

    /**
     * backendRestoreAliases — #B241 egress: fold every alias outcome back
     * onto the original addressing, so the summary keeps today's contract.
     *
     * Error keys move to the DOM-name bracket form (the addressing the
     * client's error rendering looks up). On `.data` — which the engine has
     * already materialized (bracket originals arrive nested) — the alias
     * flat keys are stripped and their outcomes applied at the original
     * spot: an alias the engine dropped (an `exclude` directive) drops the
     * original leaf too, an alias a transform rewrote wins over the raw
     * value. Parents emptied BY AN EXCLUSION are pruned along that alias's
     * path only — an empty object the caller posted is not this function's
     * to remove. A path is followed through OWN properties only (#B1285), and
     * a list is written only at a slot it already holds (#B1291).
     *
     * @inner
     * @private
     * @param {object} result - the { isValid, error, data } summary (mutated)
     * @param {object} aliases - backendAliasAugment's return value
     * @returns {object} result
     */
    var backendRestoreAliases = function (result, aliases) {
        var alias = null, meta = null;
        var errors = {};
        for (alias in (result.error || {})) {
            meta = aliases.map[alias];
            if ( !meta ) {
                errors[alias] = result.error[alias];
            } else if ( meta.kind == 'bracket' ) {
                errors[meta.original] = result.error[alias];
            } else {
                errors[backendAliasToBracketName(meta.rootKey, meta.path)] = result.error[alias];
            }
        }
        result.error = errors;

        var data = result.data;
        if ( !data || typeof(data) != 'object' ) {
            return result;
        }
        for (alias in aliases.map) {
            meta = aliases.map[alias];
            var aliasKept = Object.prototype.hasOwnProperty.call(data, alias);
            var aliasValue = aliasKept ? data[alias] : undefined;
            delete data[alias];

            var segments = ( meta.kind == 'bracket' )
                ? meta.original.replace(/\]/g, '').split(/\[/g)
                : meta.path;
            var sLen = segments.length - 1;
            // #B1285 — the path is followed through OWN properties only: an inherited member is
            // not a level of the data
            // was: parent = parent[ segments[s] ];
            // (the pruning walk below follows the same path, so it needs no test of its own)
            var parent = data, s = 0;
            for (; s < sLen && parent; ++s) {
                parent = Object.prototype.hasOwnProperty.call(parent, segments[s]) ? parent[ segments[s] ] : null;
            }
            if ( !parent || typeof(parent) != 'object' ) {
                continue;
            }
            if ( !aliasKept ) {
                delete parent[ segments[sLen] ];
                // walk back up THIS path only, dropping parents the exclusion emptied
                for (var back = sLen - 1; back >= 0; --back) {
                    var holder = data, b = 0;
                    for (; b < back && holder; ++b) {
                        holder = holder[ segments[b] ];
                    }
                    if (
                        holder
                        && backendIsPlainObject(holder[ segments[back] ])
                        && Object.keys(holder[ segments[back] ]).length === 0
                    ) {
                        delete holder[ segments[back] ];
                    } else {
                        break;
                    }
                }
            // #B1291 — a list is written at a slot it already holds: never its `length`, never a slot
            // past its end (one such write made a list of 4,294,967,295 slots)
            // was: } else {
            } else if ( !Array.isArray(parent) || ( /^(0|[1-9]\d*)$/.test(segments[sLen]) && +segments[sLen] < parent.length ) ) {
                parent[ segments[sLen] ] = aliasValue;
            }
        }
        return result;
    };

    /**
     * Backend init — the server half of form-body validation.
     *
     * Builds the fields map from the posted payload, parses the rule set
     * into the dotted canon, and runs the engine. #B241: bracket-notation
     * and nested-authored rule keys join through synthesized dotted aliases
     * (see backendAliasAugment above); verdict keys and the data egress are
     * restored to the original addressing before returning. The no-rules
     * branch is untouched and keeps returning the payload verbatim. An own
     * `__proto__` key of the payload is never a field (#B1285).
     *
     * @inner
     * @private
     * @param {object} rules - the form's rule set (authored keys)
     * @param {object} data - the posted payload
     * @param {string} [formId]
     * @param {string} [culture]
     * @returns {object} the { isValid, error, data } summary, or a bare
     *   FormValidator instance on the no-rules branch
     */
    var backendInit = function (rules, data, formId, culture) {

        var $form = ( typeof(formId) != 'undefined' ) ? { 'id': formId } : null;
        var fields = {};

        for (var field in data) {
            // #B1285 — `__proto__` is never a field: this write would set the prototype of the map
            if ( field === '__proto__' ) { continue }
            fields[field] = data[field]
        }


        // parsing rules
        if ( typeof(rules) != 'undefined' && rules.count() > 0 ) {

            // #B241 — join bracket/nested rule keys through dotted aliases
            var backendAliases = backendAliasAugment(fields, data);

            try {
                parseRules(rules, '');
                rules = checkForRulesImports(rules);
            } catch (err) {
                throw err
            }

            backendProto.rules = instance.rules;

            var backendResult = validate($form, fields, null, instance.rules, null, culture);
            if (
                backendAliases.count > 0
                && backendResult
                && typeof(backendResult.isValid) == 'function'
                && typeof(backendResult.error) != 'undefined'
            ) {
                backendRestoreAliases(backendResult, backendAliases);
            }
            return backendResult;

        } else {
            // without rules - by hand
            return new FormValidator(fields, undefined, undefined, undefined, culture)
        }
    }


    /**
     * GFF definitions
     * */
    var setOptions = function (options) {
        options = merge(options, xhrOptions);
        xhrOptions = options;

        return this;
    }


    /**
     * getFormById
     *
     * @param {string} formId
     *
     * @returns {object} $form
     *
     * @throws {Error} When `formId` resolves via document.getElementById to a non-FORM
     *                 element. Same shape and root cause as validateFormById's @throws —
     *                 a sibling <p id="X"> / <div id="X"> shares the id with a later-
     *                 loaded <form id="X"> (popin / AJAX fragment).
     * */
    var getFormById = function(formId) {
        var $form = null, _id = formId;

        if ( !instance['$forms'] )
            throw new Error('`$forms` collection not found');

        if ( typeof(_id) == 'undefined') {
            throw new Error('[ FormValidator::getFormById(formId) ] `formId` is missing')
        }

        _id = _id.replace(/\#/, '');

        // in case form is created on the fly and is not yet registered
        var $candidate = document.getElementById(_id);
        if ($candidate != null && typeof (instance['$forms'][_id]) == 'undefined') {

            // Same fail-loud guard as validateFormById's else branch —
            // document.getElementById returns the first matching element regardless
            // of tag, so a sibling <p id="X"> / <div id="X"> / etc. wins over a
            // later-loaded <form id="X">. Surface the collision instead of letting
            // initForm register the non-FORM element in instance.$forms (polluting
            // subsequent lookups) and crash later inside bindForm with
            // `Cannot read properties of undefined (reading 'length')`.
            if ( !($candidate instanceof HTMLFormElement) ) {
                throw new Error(
                    '[ FormValidator::getFormById(formId) ] `' + _id + '` resolves to <'
                    + $candidate.tagName + '>, not a FORM. A non-FORM element shares the same id as '
                    + 'the target form — rename one of them so the id is unique.'
                );
            }

            initForm( $candidate );
        }

        if ( typeof(instance.$forms[_id]) != 'undefined' ) {
            instance['$forms'][_id].withUserBindings = true;

            if ( typeof(this.$forms) != 'undefined' && typeof(this.$forms[_id]) == 'undefined' ) {
                $form = this.$forms[_id] = instance['$forms'][_id];
            } else {
                $form = instance.$forms[_id];
            }
        }

        if (!$form) {
            throw new Error('Validator::getFormById(...) exception: could not retrieve form `'+ _id +'`');
        }

        if ( !$form.binded) {
            var $target = $form.target;
            bindForm($target);
            $form = instance.$forms[_id];
        }



        // update toolbar
        if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
            // update toolbar
            if (!gina.forms.errors)
                gina.forms.errors = {};

            var objCallback = {
                id      : _id,
                rules   : instance.$forms[_id].rules
            };
            if ( typeof(instance.$forms[_id].errors) != 'undefined' ) {
                objCallback.errors = instance.$forms[_id].errors
            }

            window.ginaToolbar.update('forms', objCallback);
        }

        return $form;
    }

    /**
     * isPopinContext
     *
     * @returns {boolean} isPopinContext
     */
    var isPopinContext = function() {
        var isPopinInUse = false, $activePopin = null;

        if ( gina.hasPopinHandler && gina.popinIsBinded ) {
            $activePopin = gina.popin.getActivePopin();
        }

        if ( $activePopin && $activePopin.isOpen ) {
            isPopinInUse = true;
        }

        return isPopinInUse;
    }

    /**
     * popinStillContaining
     *
     * #gh76 — the settle-time half of the containment rule: the popin captured at
     * submit, if it is still open and its element still contains the form (a close +
     * reopen in flight wipes and refetches the content, so the captured form is detached
     * and the answer must not land in content the user has since navigated to).
     *
     * @param {object|null} $captured - the popin captured at submit (`sendCtx.popin`)
     * @param {HTMLElement} $formEl - the form element
     *
     * @returns {object|null} $popin
     *
     * @example
     * var $popin = popinStillContaining(sendCtx.popin, $target); // null => legacy payload
     */
    var popinStillContaining = function($captured, $formEl) {
        var $dialog = null;
        if ( !$captured || !$captured.isOpen ) {
            return null;
        }
        $dialog = ( $captured.id ) ? document.getElementById($captured.id) : null;
        return ( $dialog && $dialog.contains($formEl) ) ? $captured : null;
    }

    /**
     * warnIfOldRuleRouted
     *
     * #gh76 — dev-only notice when the retired "active popin" rule would have routed a
     * PAGE form's answer or redirect into a popin the form is not inside. The one
     * conceivable reliance on that routing is a non-modal popin deliberately updated by a
     * page form; the notice is how such a page finds out. Two messages: the popin was
     * open (its content would have been replaced) vs loading, not open (a false 422
     * would have been raised).
     *
     * @param {object|null} $captured - the popin captured at submit
     * @param {object|null} $routed - the popin the answer is actually routed to
     * @param {HTMLElement} $formEl - the form element
     * @param {string} what - `answer` or `redirect`, for the message
     *
     * @returns {undefined}
     *
     * @example
     * warnIfOldRuleRouted(sendCtx.popin, $popin, $target, 'answer');
     */
    var warnIfOldRuleRouted = function($captured, $routed, $formEl, what) {
        var $old = null, $popins = null, activeId = null;
        if ( !envIsDev || $routed || $captured || typeof(gina.popin) == 'undefined' || !gina.popin ) {
            return;
        }
        // what getActivePopin() resolved before #gh76: the first open popin, else the
        // popin `activePopinId` names in ANY state
        $old = gina.popin.getActivePopin();
        if ( !$old ) {
            $popins  = gina.popin.$popins || {};
            activeId = gina.popin.activePopinId;
            $old     = ( activeId && $popins[activeId] ) ? $popins[activeId] : null;
        }
        if ( !$old ) {
            return;
        }
        try {
            console.warn('[FormValidator][popin] the HTML '+ what +' of form `#'+ $formEl.id +'` is delivered to its own handler: the form is not inside popin `'+ $old.name +'`, which is '+ ( $old.isOpen ? 'open (the former routing rule would have replaced its content)' : 'loading, not open (the former routing rule would have raised a false 422 error)' ) +'.');
        } catch (e) {}
    }


    /**
     * warnIfOldRulePlacedUpload
     *
     * #B572 — dev-only notice, the staged-upload twin of `warnIfOldRuleRouted`: the
     * retired "active popin" rule placed a PAGE form's virtual upload form — and with it
     * the preview lookups and the staging request's popin headers — inside whichever popin
     * happened to be open, where the staged metadata never reached the form. Containment
     * now decides the placement; this is how a page that relied on the old placement
     * finds out. Only an OPEN popin is named: the retired gate required `isOpen`.
     *
     * @param {object|null} $owner - the popin containing the real form (null for a page form)
     * @param {HTMLElement} $formEl - the real form the file input belongs to
     * @param {HTMLElement} $inputEl - the file input
     *
     * @returns {undefined}
     *
     * @example
     * warnIfOldRulePlacedUpload($ownerPopin, $el.form, $el);
     */
    var warnIfOldRulePlacedUpload = function($owner, $formEl, $inputEl) {
        var $old = null;
        if ( !envIsDev || $owner || typeof(gina.popin) == 'undefined' || !gina.popin ) {
            return;
        }
        // what isPopinContext() resolved before #B572: the first OPEN popin
        $old = ( typeof(gina.popin.getActivePopin) == 'function' ) ? gina.popin.getActivePopin() : null;
        if ( !$old || !$old.isOpen ) {
            return;
        }
        try {
            console.warn('[FormValidator][popin] the staged upload of `#'+ ( ( $inputEl && $inputEl.id ) ? $inputEl.id : '' ) +'` (form `#'+ ( ( $formEl && $formEl.id ) ? $formEl.id : '' ) +'`) is placed with its own form: the form is not inside popin `'+ $old.name +'`, which is open (the former rule would have placed the upload inside it and its metadata would never have reached the form).');
        } catch (e) {}
    }

    /**
     * The swap strategies `data-gina-form-swap` accepts (#gh76 slice 2) — htmx's `hx-swap`
     * values, applied with the matching DOM operation.
     * @constant {string[]}
     */
    var SWAP_STRATEGIES = ['innerHTML', 'outerHTML', 'textContent', 'beforebegin', 'afterbegin', 'beforeend', 'afterend', 'delete', 'none'];

    /**
     * resolveSwapTarget
     *
     * #gh76 slice 2 — resolves a form's `data-gina-form-target` value to an element, at
     * SUBMIT time, with htmx's `hx-target` grammar: `this` (the form itself),
     * `closest <selector>` (the closest ancestor OR the form), `find <selector>` (the first
     * descendant), or a CSS selector (the first match in the document). `next` and
     * `previous` are reserved: refused with a message naming them, so a later addition is
     * purely additive.
     *
     * @param {HTMLFormElement} $formEl - the submitting form
     * @param {string} value - the attribute value
     *
     * @returns {{target: (HTMLElement|undefined), error: (string|undefined)}}
     *
     * @example
     * resolveSwapTarget($form, 'closest li'); // => { target: <li> }
     * resolveSwapTarget($form, '#nowhere');   // => { error: 'no element matches `#nowhere`' }
     */
    var resolveSwapTarget = function($formEl, value) {
        var v = ( typeof(value) == 'string' ) ? value.trim() : '';
        var m = null, keyword = null, selector = null, $el = null;
        if ( v === '' ) {
            return { error: 'empty value' };
        }
        if ( v === 'this' ) {
            return { target: $formEl };
        }
        try {
            m = v.match(/^(closest|find|next|previous)(?:\s+(.+))?$/i);
            if (m) {
                keyword  = m[1].toLowerCase();
                selector = ( m[2] || '' ).trim();
                if ( keyword === 'next' || keyword === 'previous' ) {
                    return { error: '`'+ keyword +'` targeting is reserved and not supported yet' };
                }
                if ( selector === '' ) {
                    return { error: '`'+ keyword +'` needs a selector' };
                }
                $el = ( keyword === 'closest' ) ? $formEl.closest(selector) : $formEl.querySelector(selector);
            } else {
                $el = document.querySelector(v);
            }
        } catch (selectorErr) {
            return { error: 'invalid selector `'+ v +'`: '+ (selectorErr.message || selectorErr) };
        }
        return ( $el ) ? { target: $el } : { error: 'no element matches `'+ v +'`' };
    }

    /**
     * refuseSend
     *
     * #gh76 slice 2 — refuses a submit BEFORE any request leaves (a declared target or swap
     * strategy that cannot be honoured): releases what the submit armed and delivers the
     * refusal to the form's error channels as `{ status: 422, reason: 'targetError', … }`.
     * Runs before the request is opened, so no `disabled`/`data-gina-form-loading` lock
     * exists yet; the #B247 trigger arm does, and is released.
     *
     * @param {object} $form - the form's registry entry
     * @param {HTMLFormElement} $target - the form element
     * @param {string} id - the form id
     * @param {boolean} hFormIsRequired - whether the declared-callback channel is armed
     * @param {string} attribute - the offending attribute name
     * @param {string} value - its value
     * @param {string} why - the reason
     * @param {boolean} [ownedByEarlierSend] - a PREVIOUS request was already in flight when
     *      this attempt reached `send()` (read before it claimed `isSending`). When true the
     *      refusal delivers its error but touches neither `isSending`/`sent` nor the loading
     *      state: both belong to the request still running, whose own settle releases them.
     *      `armSubmitLoading` is first-wins, so this refused attempt armed nothing of its own
     *      — the same ownership rule the validation-rejected path applies (#B247).
     *
     * @returns {undefined}
     *
     * @example
     * refuseSend($form, $target, id, hFormIsRequired, 'data-gina-form-target', '#nowhere', 'no element matches `#nowhere`', false);
     */
    var refuseSend = function($form, $target, id, hFormIsRequired, attribute, value, why, ownedByEarlierSend) {
        var result = {
            status          : 422,
            error           : attribute +': '+ why,
            reason          : 'targetError',
            attribute       : attribute,
            value           : value,
            transportError  : false
        };
        if ( !ownedByEarlierSend ) {
            $form.isSending = false;
            $form.sent      = false;
            if ( instance.$forms[id] ) {
                instance.$forms[id].isSending = false;
                instance.$forms[id].sent      = false;
            }
            disarmSubmitLoading($form);
        }
        $form.eventData.error = result;
        if (envIsDev) {
            try { console.error('[FormValidator][swap] submit of form `#'+ id +'` refused — '+ result.error); } catch (e) {}
        }
        triggerEvent(gina, $target, 'error.' + id, result);
        if (hFormIsRequired)
            triggerEvent(gina, $target, 'error.' + id + '.hform', result);
    }

    /**
     * #gh76 slice 4 — the three things a submit can do when the region its answer is bound
     * for is already owned by a request in flight. `data-gina-form-sync` names one of them;
     * most forms never need to, because the default is DERIVED from the swap strategy they
     * already declared (see `deriveSync`).
     * @constant {string[]}
     */
    var SYNC_STRATEGIES = ['drop', 'replace', 'queue'];

    /**
     * #gh76 slice 4 — the swap strategies that REPLACE what a region holds, as opposed to
     * adding to it. They are what makes the default derivable: an answer about to overwrite
     * the region makes the answer still on the wire moot, so the newer submit wins. The five
     * that remain — the four insertion points and `none` — have no conflict to resolve, so
     * two such answers both land, exactly as they always have.
     * @constant {string[]}
     */
    var REPLACING_SWAPS = ['innerHTML', 'outerHTML', 'textContent', 'delete'];

    /**
     * #gh76 slice 4 — per-KEY coordination state, keyed on the element a form's answer is
     * bound for: its resolved swap target, or the form itself when it declares none. A
     * WeakMap because a swapped-away target is a NEW element — the old entry is collected
     * with it, and a different element is legitimately a different key.
     *
     * There is no sequence counter: `#B175` gives every send its own XHR, so the XHR object
     * IS the identity a late settle is checked against, exactly and without a counter to
     * keep in step.
     *
     * @type {WeakMap<Element, {xhr: (XMLHttpRequest|null), ctx: (object|null), queue: Array<Function>}>}
     */
    var syncRegistry = new WeakMap();

    /**
     * #gh76 slice 4 — how many in-flight requests currently hold each element disabled
     * through `data-gina-form-disabled-elt`. Overlapping requests naming the same element
     * release it once, at the last settle. Only elements WE disabled are ever counted, so an
     * authored `disabled` can never be cleared by us.
     *
     * @type {WeakMap<Element, number>}
     */
    var disabledRefs = new WeakMap();

    /**
     * syncNotice
     *
     * #gh76 slice 4 — dev-mode console notice for a coordination decision that silently
     * changes what a submit did (dropped, queued, superseded). Production stays quiet: these
     * are the declared outcomes, not errors.
     *
     * @param {string} id - the form id
     * @param {string} msg - what happened
     *
     * @returns {undefined}
     *
     * @example
     * syncNotice('add-row', 'submit dropped — a request already owns this target');
     *
     * @inner
     */
    var syncNotice = function(id, msg) {
        if (envIsDev) {
            try { console.warn('[FormValidator][sync] form `#'+ id +'`: '+ msg); } catch (e) {}
        }
    }

    /**
     * parseSync
     *
     * #gh76 slice 4 — parses an explicit `data-gina-form-sync` value into `{ strategy }`.
     *
     * Three htmx spellings are deliberately REFUSED rather than implemented, each with a
     * message naming the reason and what to write instead — gina refuses what it will not
     * honour rather than parsing it into silence:
     *  - `abort` means "anything that comes next may cancel me", htmx's idiom for a
     *    disposable GET. A gina submit is a validated POST with side effects, never
     *    disposable; `replace` and `drop` cover both halves of what it was reaching for.
     *  - the `queue` modifiers exist in htmx because its trigger spec has `queue:` modifiers
     *    too. Gina has no trigger spec, and one submit waiting per region is the only
     *    behaviour the region can act on.
     *  - `<selector>:<strategy>` names the element to coordinate on. Gina already knows it:
     *    it is the resolved swap target.
     *
     * @param {string} value - the attribute value
     *
     * @returns {{strategy: (string|undefined), error: (string|undefined)}}
     *
     * @example
     * parseSync('replace');    // => { strategy: 'replace' }
     * parseSync('queue');      // => { strategy: 'queue' }
     * parseSync('abort');      // => { error: '`abort` is not supported: … Use `replace` …' }
     *
     * @inner
     */
    var parseSync = function(value) {
        var v = ( typeof(value) == 'string' ) ? value.trim().toLowerCase() : '';
        var m = null;
        if ( v === '' ) {
            return { error: 'empty value' };
        }
        if ( v.indexOf(':') > -1 ) {
            return { error: '`<selector>:<strategy>` keying is not supported — the key is the resolved `data-gina-form-target`, so there is nothing to name; write the strategy alone' };
        }
        if ( /^abort\b/.test(v) ) {
            return { error: '`abort` is not supported — it means `anything may cancel me`, which fits a disposable GET, not a submit with rules and side effects; use `replace` to let the newer submit take over, or `drop` to yield to the one running' };
        }
        m = v.match(/^(drop|replace|queue)(?:\s+(\S+))?$/);
        if ( !m ) {
            return { error: 'unknown strategy `'+ v +'` (one of '+ SYNC_STRATEGIES.join(', ') +')' };
        }
        if ( m[2] ) {
            return { error: '`'+ m[1] +'` takes no modifier (found `'+ m[2] +'`) — the key is the resolved swap target, and one submit waits per region, the most recent one' };
        }
        return { strategy: m[1] };
    }

    /**
     * deriveSync
     *
     * #gh76 slice 4 — the DEFAULT, for a form that declares no `data-gina-form-sync`: read
     * from the swap strategy the form already declared, so the common case coordinates with
     * nothing written in the markup.
     *
     * A form whose answer REPLACES a region coordinates on that region — an answer still on
     * the wire is about to be overwritten, so it is moot and the newer submit supersedes it.
     * A form whose answer is INSERTED, or writes nothing, has no conflict to resolve: both
     * land, exactly as they always have. A form declaring no target coordinates on nothing —
     * the module-wide one-at-a-time rule is the only thing that governs it, unchanged.
     *
     * This is the decision neither htmx nor Turbo can make for you: htmx knows nothing about
     * the answer until it arrives, and Turbo treats every submit as a navigation, so newest
     * wins for everything. Gina knows, at submit time, what the answer is going to do.
     *
     * The target must RESOLVE here. An unresolvable one is refused by the pre-flight a few
     * lines below, and a submit already on its way to a refusal must never abort a running
     * request on the way.
     *
     * @param {HTMLFormElement} $formEl - the submitting form
     *
     * @returns {?{strategy: string, derived: boolean, key: HTMLElement, swap: string}}
     *
     * @example
     * // <form data-gina-form-target="#rows">
     * deriveSync($form); // => { strategy: 'replace', derived: true, key: <ul id="rows">, swap: 'innerHTML' }
     * // <form data-gina-form-target="#rows" data-gina-form-swap="beforeend">
     * deriveSync($form); // => null — an insertion has nothing to resolve
     *
     * @inner
     */
    var deriveSync = function($formEl) {
        var targetAttr = $formEl.getAttribute('data-gina-form-target');
        var swapAttr   = null, strategy = '', resolved = null;
        if ( targetAttr === null ) {
            return null;
        }
        swapAttr = $formEl.getAttribute('data-gina-form-swap');
        // read exactly as the pre-flight reads it, case included: a value it would refuse
        // must not coordinate here either
        strategy = ( swapAttr === null ) ? 'innerHTML' : swapAttr.trim();
        if ( REPLACING_SWAPS.indexOf(strategy) < 0 ) {
            return null;
        }
        resolved = resolveSwapTarget($formEl, targetAttr);
        if ( resolved.error || !resolved.target ) {
            return null;
        }
        return { strategy: 'replace', derived: true, key: resolved.target, swap: strategy };
    }

    /**
     * decideSync
     *
     * #gh76 slice 4 — the pure overlap decision: what this submit does when the key it
     * coordinates on is, or is not, already owned by a request in flight.
     *
     * A key nobody owns is never a decision: every strategy proceeds. When one IS owned,
     * `drop` yields, `replace` takes the slot, and `queue` defers until it is free. There is
     * no state carried on the entry for this — the strategy of the submit ARRIVING decides,
     * because it is the one whose answer is about to land.
     *
     * @param {object} parsed - a parseSync() or deriveSync() result
     * @param {object} [entry] - the key's registry entry, when it has one
     *
     * @returns {{action: string, abortPrevious: (boolean|undefined)}}
     *
     * @example
     * decideSync({ strategy: 'drop' }, { xhr: {} });     // => { action: 'drop' }
     * decideSync({ strategy: 'replace' }, { xhr: {} });  // => { action: 'proceed', abortPrevious: true }
     * decideSync({ strategy: 'queue' }, null);           // => { action: 'proceed', abortPrevious: false }
     *
     * @inner
     */
    var decideSync = function(parsed, entry) {
        var busy = !!( entry && entry.xhr );
        if ( !busy ) {
            return { action: 'proceed', abortPrevious: false };
        }
        switch ( parsed.strategy ) {
            case 'drop':
                return { action: 'drop' };
            case 'replace':
                return { action: 'proceed', abortPrevious: true };
            case 'queue':
                return { action: 'queue' };
        }
        return { action: 'proceed', abortPrevious: false };
    }

    /**
     * queueSyncSend
     *
     * #gh76 slice 4 — holds a deferred submit until its key's slot is free. Exactly ONE waits
     * per key: a submit arriving while another already waits replaces it, because what the
     * user asked for last is what they meant. Drained by the settle chokepoint.
     *
     * @param {object} entry - the key's registry entry
     * @param {Function} replay - re-enters send() with the caller's original arguments
     *
     * @returns {undefined}
     *
     * @example
     * queueSyncSend(entry, function () { send.call(receiver, data, options); });
     *
     * @inner
     */
    var queueSyncSend = function(entry, replay) {
        entry.queue = [ replay ];
    }

    /**
     * shiftSyncQueue
     *
     * #gh76 slice 4 — runs the next deferred submit for a key, once that key's slot is free.
     * Guarded on the slot ACTUALLY being free: a settle that was superseded by a `replace`
     * never shifts, because the request that replaced it claims the slot immediately
     * afterwards and would race the one this shift started.
     *
     * @param {object} [entry] - the key's registry entry
     *
     * @returns {undefined}
     *
     * @example
     * shiftSyncQueue(syncRegistry.get($list));
     *
     * @inner
     */
    var shiftSyncQueue = function(entry) {
        var next = null;
        if ( !entry || entry.xhr || !entry.queue || !entry.queue.length ) {
            return;
        }
        next = entry.queue.shift();
        try {
            next();
        } catch (queueErr) {
            if (envIsDev) {
                try { console.error('[FormValidator][sync] a queued submit failed: '+ ( queueErr.message || queueErr )); } catch (e) {}
            }
        }
    }

    /**
     * resolveSyncKey
     *
     * #gh76 slice 4 — the element a form coordinates on: its resolved swap target, or the
     * form itself when it declares none. Keying on the TARGET is what closes the reorder the
     * issue describes — two forms answering into one `#list` are invisible to a form-keyed
     * guard. A declared target that does not resolve falls back to the form, and that submit
     * is refused a few lines further down anyway, so the key it briefly used is moot.
     *
     * @param {HTMLFormElement} $formEl - the submitting form
     *
     * @returns {HTMLElement}
     *
     * @example
     * resolveSyncKey($form); // => <ul id="list">
     *
     * @inner
     */
    var resolveSyncKey = function($formEl) {
        var attr = $formEl.getAttribute('data-gina-form-target');
        var resolved = null;
        if ( attr === null ) {
            return $formEl;
        }
        resolved = resolveSwapTarget($formEl, attr);
        return ( resolved.target ) ? resolved.target : $formEl;
    }

    /**
     * resolveDisabledElts
     *
     * #gh76 slice 4 — resolves a `data-gina-form-disabled-elt` value: a comma-separated list,
     * each part carrying the `data-gina-form-target` grammar (`this`, `closest …`, `find …`,
     * a CSS selector; `next`/`previous` reserved). A part that resolves to nothing is an
     * ERROR, not a silent skip: the attribute exists so a user cannot act twice, and a typo
     * that quietly disables nothing is the very failure it was added to prevent.
     *
     * @param {HTMLFormElement} $formEl - the submitting form
     * @param {string} value - the attribute value
     *
     * @returns {{elements: (Array<HTMLElement>|undefined), error: (string|undefined)}}
     *
     * @example
     * resolveDisabledElts($form, 'closest fieldset, #save'); // => { elements: [<fieldset>, <button>] }
     * resolveDisabledElts($form, '#nope');                   // => { error: '`#nope`: no element matches `#nope`' }
     *
     * @inner
     */
    var resolveDisabledElts = function($formEl, value) {
        var raw   = ( typeof(value) == 'string' ) ? value : '';
        var parts = raw.split(',');
        var out = [], i = 0, part = null, resolved = null;
        if ( raw.trim() === '' ) {
            return { error: 'empty value' };
        }
        for (; i < parts.length; ++i) {
            part = parts[i].trim();
            if ( part === '' ) {
                return { error: 'empty part at position '+ ( i + 1 ) };
            }
            resolved = resolveSwapTarget($formEl, part);
            if ( resolved.error ) {
                return { error: '`'+ part +'`: '+ resolved.error };
            }
            if ( out.indexOf(resolved.target) < 0 ) {
                out.push(resolved.target);
            }
        }
        return { elements: out };
    }

    /**
     * disableForRequest
     *
     * #gh76 slice 4 — holds one element disabled for the life of a request, refcounted so
     * overlapping requests naming the same element release it once. An element ALREADY
     * disabled without our marker was disabled by the page: it is left untouched and not
     * counted, so the release can never clear a state we did not set.
     *
     * @param {HTMLElement} $el - the element to hold disabled
     * @param {string} formId - written to `data-gina-disabled-by` as provenance
     *
     * @returns {boolean} whether this request now holds the element
     *
     * @example
     * disableForRequest($fieldset, 'add-row'); // => true
     *
     * @inner
     */
    var disableForRequest = function($el, formId) {
        var n = disabledRefs.get($el) || 0;
        if ( n === 0 ) {
            if ( $el.hasAttribute('disabled') ) {
                return false;
            }
            $el.setAttribute('disabled', '');
            $el.setAttribute('data-gina-disabled-by', formId);
        }
        disabledRefs.set($el, n + 1);
        return true;
    }

    /**
     * releaseDisabledElts
     *
     * #gh76 slice 4 — releases the elements one request held, at its settle. Decrements each
     * refcount and clears `disabled` only at zero, and only on an element still carrying our
     * own `data-gina-disabled-by` marker.
     *
     * @param {Array<HTMLElement>} [elements] - what this request held
     *
     * @returns {undefined}
     *
     * @example
     * releaseDisabledElts(sendCtx.disabledElts);
     *
     * @inner
     */
    var releaseDisabledElts = function(elements) {
        var i = 0, $el = null, n = 0;
        if ( !elements || !elements.length ) {
            return;
        }
        for (; i < elements.length; ++i) {
            $el = elements[i];
            n   = disabledRefs.get($el) || 0;
            if ( n > 1 ) {
                disabledRefs.set($el, n - 1);
                continue;
            }
            disabledRefs['delete']($el);
            if ( $el.getAttribute('data-gina-disabled-by') !== null ) {
                $el.removeAttribute('disabled');
                $el.removeAttribute('data-gina-disabled-by');
            }
        }
    }

    /**
     * warnOobRefusals
     *
     * #gh76 slice 3 — dev-mode notice for every out-of-band element that did not swap for a
     * REASON (no id, no page match, reserved or unknown value, cancelled). `swap="none"`
     * writes nothing by design and carries no reason, so it is not reported.
     *
     * @param {string} id - the form id
     * @param {Array<{id: (string|null), strategy: string, swapped: boolean, reason: (string|undefined)}>} list - `applyOobSwaps().list`
     *
     * @returns {undefined}
     *
     * @example
     * warnOobRefusals(id, run.list);
     */
    var warnOobRefusals = function(id, list) {
        if ( !envIsDev || !list ) return;
        for (var i = 0; i < list.length; ++i) {
            if ( !list[i].swapped && list[i].reason ) {
                try { console.warn('[FormValidator][swap] form `#'+ id +'`: out-of-band element `'+ (list[i].id || '(no id)') +'` not swapped — '+ list[i].reason); } catch (e) {}
            }
        }
    }

    /**
     * applyResponseOverrides
     *
     * #gh76 §6 — the server's last word on where a `text/html` answer goes and how: three
     * response headers, read at settle AFTER the answer is known to be HTML and BEFORE the
     * swap-target fork and `beforeswap` (htmx's order, so a listener keeps the final say):
     *   `X-Gina-Retarget` — the `data-gina-form-target` grammar (`this`, `closest`, `find`,
     *     a selector; `next`/`previous` refused), resolved from the submitting form through
     *     resolveSwapTarget. On success it BECOMES the target and `sendCtx.targetAttr` names
     *     the header: a declaration made by the server, so it wins over the popin exactly as
     *     a declared attribute does, and it creates a target where none was declared.
     *   `X-Gina-Reswap` — one of SWAP_STRATEGIES, replacing the declared strategy.
     *   `X-Gina-Reselect` — a selector applied to the answer, replacing `data-gina-form-select`.
     * The invalid-value rule is ASYMMETRIC, each half consistent with a rule that already
     * exists. A Retarget that cannot be resolved means NO swap (`applied: false` + the
     * reason, and the target is dropped): slice 2's settle-time refusal for a target that
     * left the document — inserting into the declared target could land the answer in the
     * wrong DOM when the server plainly meant somewhere else. A Reswap or Reselect that
     * fails validation is IGNORED and the declared value kept: a modifier on a known target,
     * and htmx degrades an invalid `HX-Reswap` the same way. Either without a target —
     * declared or retargeted — is ignored too (`reason: 'noTarget'`). Never a 422: a
     * misconfiguration surfacing as an error after a successful write is the false-422
     * shape slice 1 removed. Dev-mode console notices name every refused or ignored value.
     * SAME-ORIGIN ONLY. All three are honoured only from a response whose origin is the
     * page's own (`xhr.responseURL` — the URL after redirects — against
     * `window.location.origin`): a responder elsewhere may not choose the element its
     * answer lands in, nor reshape or trim the swap the author declared. A cross-origin
     * Retarget is refused exactly as an unresolvable one (no swap, `reason: 'crossOrigin'`);
     * a cross-origin Reswap/Reselect is ignored and the declared value kept. Fail-closed: a
     * missing or unparseable `responseURL`, or an opaque origin on either side, reads as
     * not-same-origin. htmx has no such read because `selfRequestsOnly` refuses the
     * cross-origin REQUEST; a form here posts to its raw `action`, so the gate is at the read.
     *
     * Returns the report — `null` when the answer carried none of the three — and stores it
     * on `sendCtx.overrides`, from where `beforeswap` and the success payload carry it.
     *
     * @param {XMLHttpRequest} xhr - the settled transport (its `getResponseHeader` and `responseURL`)
     * @param {object} sendCtx - the per-send capture (`target`/`targetAttr`/`swap`/`select` mutated)
     * @param {HTMLFormElement} $target - the submitting form (the `this`/`closest`/`find` base)
     * @param {string} id - the form id (notices)
     *
     * @returns {(null|{retarget: (object|undefined), reswap: (object|undefined), reselect: (object|undefined)})}
     *   each entry `{ value, applied, reason }` (`reason` only when not applied)
     *
     * @example
     * applyResponseOverrides(xhr, sendCtx, $target, id); // => { retarget: { value: '#totals', applied: true } }
     */
    var applyResponseOverrides = function(xhr, sendCtx, $target, id) {
        var read = function(name) {
            var v = null;
            try { v = xhr.getResponseHeader(name); } catch (headerErr) { v = null; }
            return ( typeof(v) == 'string' ) ? v.trim() : null;
        };
        var retarget    = read('X-Gina-Retarget')
            , reswap    = read('X-Gina-Reswap')
            , reselect  = read('X-Gina-Reselect')
            , report    = null
            , resolved  = null
            , hasTarget = false
            , notice    = function(msg) {
                if (envIsDev) {
                    try { console.warn('[FormValidator][swap] form `#'+ id +'`: '+ msg); } catch (e) {}
                }
            }
        ;
        if ( retarget === null && reswap === null && reselect === null ) {
            return null;
        }
        // #gh76 §6 — same-origin only. The headers are honoured from a response whose
        // origin is the page's own: a responder elsewhere may not choose the element its
        // answer lands in, nor reshape or trim the swap the author declared. htmx never
        // needs this read (`selfRequestsOnly` refuses the cross-origin REQUEST); a form
        // here posts to its raw `action`, so the gate belongs at the read. Fail-closed: no
        // `responseURL` (a transport that cannot say where the answer came from), an
        // unparseable one, or an opaque origin on either side (`'null'` — two opaque
        // origins are never the same origin, whatever the string says) all read as
        // not-same-origin. `responseURL` is the URL AFTER redirects, so a same-origin
        // action that was redirected elsewhere is refused too.
        var sameOrigin  = false
            , resOrigin = 'an unknown origin'
        ;
        try {
            var docOrigin = window.location.origin
                , resURL  = xhr.responseURL
            ;
            if ( typeof(docOrigin) == 'string' && docOrigin !== '' && docOrigin !== 'null'
                && typeof(resURL) == 'string' && resURL !== '' ) {
                resOrigin  = new URL(resURL, window.location.href).origin;
                sameOrigin = ( resOrigin === docOrigin );
            }
        } catch (originErr) {
            sameOrigin = false;
        }
        if ( !sameOrigin ) {
            report = {};
            if ( retarget !== null ) {
                report.retarget    = { value: retarget, applied: false, reason: 'crossOrigin' };
                sendCtx.targetAttr = 'X-Gina-Retarget';
                sendCtx.target     = null;
                notice('`X-Gina-Retarget: '+ retarget +'` refused — the answer came from '+ resOrigin +', not from this page\'s origin; nothing swapped');
            }
            if ( reswap !== null ) {
                report.reswap = { value: reswap, applied: false, reason: 'crossOrigin' };
                notice('`X-Gina-Reswap: '+ reswap +'` ignored — the answer came from '+ resOrigin +', not from this page\'s origin; `'+ sendCtx.swap +'` kept');
            }
            if ( reselect !== null ) {
                report.reselect = { value: reselect, applied: false, reason: 'crossOrigin' };
                notice('`X-Gina-Reselect: '+ reselect +'` ignored — the answer came from '+ resOrigin +', not from this page\'s origin; `'+ ( sendCtx.select || 'the whole answer' ) +'` kept');
            }
            sendCtx.overrides = report;
            return report;
        }
        report = {};
        if ( retarget !== null ) {
            resolved = resolveSwapTarget($target, retarget);
            sendCtx.targetAttr = 'X-Gina-Retarget';
            if ( resolved.error ) {
                report.retarget = { value: retarget, applied: false, reason: resolved.error };
                sendCtx.target  = null;
                notice('`X-Gina-Retarget: '+ retarget +'` cannot be honoured ('+ resolved.error +') — nothing swapped');
            } else {
                report.retarget = { value: retarget, applied: true };
                sendCtx.target  = resolved.target;
            }
        }
        hasTarget = !!sendCtx.target;
        if ( reswap !== null ) {
            if ( !hasTarget ) {
                report.reswap = { value: reswap, applied: false, reason: 'noTarget' };
                notice('`X-Gina-Reswap: '+ reswap +'` ignored — the answer has no swap target');
            } else if ( SWAP_STRATEGIES.indexOf(reswap) < 0 ) {
                report.reswap = { value: reswap, applied: false, reason: 'unknown swap strategy `'+ reswap +'` (one of '+ SWAP_STRATEGIES.join(', ') +')' };
                notice('`X-Gina-Reswap: '+ reswap +'` ignored — unknown strategy, `'+ sendCtx.swap +'` kept');
            } else {
                report.reswap = { value: reswap, applied: true };
                sendCtx.swap  = reswap;
            }
        }
        if ( reselect !== null ) {
            var selectorOk = ( reselect !== '' );
            if ( selectorOk ) {
                try { document.createDocumentFragment().querySelector(reselect); } catch (selectorErr) { selectorOk = false; }
            }
            if ( !hasTarget ) {
                report.reselect = { value: reselect, applied: false, reason: 'noTarget' };
                notice('`X-Gina-Reselect: '+ reselect +'` ignored — the answer has no swap target');
            } else if ( !selectorOk ) {
                report.reselect = { value: reselect, applied: false, reason: 'invalid selector `'+ reselect +'`' };
                notice('`X-Gina-Reselect: '+ reselect +'` ignored — invalid selector, `'+ ( sendCtx.select || 'the whole answer' ) +'` kept');
            } else {
                report.reselect = { value: reselect, applied: true };
                sendCtx.select  = reselect;
            }
        }
        sendCtx.overrides = report;
        return report;
    }

    /**
     * applySwap
     *
     * #gh76 slice 2 — swaps a `text/html` answer into the target captured at submit. ONE
     * parse (`parseXhrHtmlAnswer`, the hidden inputs stripped), the optional
     * `data-gina-form-select` pick (every match, document order), the attached check, the
     * cancelable `beforeswap.<id>` event (a listener's `preventDefault()` skips the swap;
     * `detail.content` is re-read after dispatch, so a listener may rewrite it), the DOM
     * write by strategy, the region binding through the shared `bindRegion()` policy, then
     * `afterswap.<id>` (+ `.hform`). Returns the success payload; the caller's shared tail
     * emits `success`. Fail-soft on a swap that cannot happen (no `select` match, a target
     * that left the document): `swapped: false`, a dev notice, the payload still delivered
     * — the data is already saved.
     *
     * A swap that replaces or removes the submitting form (`outerHTML`/`delete` on a target
     * containing it) defers the form's own re-binding: its listeners deliver the events
     * first, then `finalizeSelfReplacement` binds the same-id replacement.
     *
     * @param {object} sendCtx - the per-send capture
     * @param {object} $form - the form's registry entry
     * @param {HTMLFormElement} $target - the form element
     * @param {string} id - the form id
     * @param {boolean} hFormIsRequired - whether the declared-callback channel is armed
     * @param {{contentType: string, content: string, status: number}} result - the legacy payload
     *
     * @returns {{contentType: string, content: string, status: number, data: (object|null), view: (object|null), target: HTMLElement, swap: string, swapped: boolean}}
     *
     * @example
     * result = applySwap(sendCtx, $form, $target, id, hFormIsRequired, result); // => { …, swapped: true }
     */
    var applySwap = function(sendCtx, $form, $target, id, hFormIsRequired, result) {
        var strategy    = sendCtx.swap || 'innerHTML'
            , $el       = sendCtx.target
            , parsed    = parseXhrHtmlAnswer(result.content)
            , content   = null
            , $nodes    = null
            , evt       = null
            , $scope    = null
            , attached  = false
            , detachesForm = false
            , payload   = {
                contentType : result.contentType,
                content     : result.content,
                status      : result.status,
                data        : parsed.data,
                view        : parsed.view,
                target      : $el,
                swap        : strategy,
                swapped     : false
            }
        ;
        // #gh76 §6 — present only when the answer carried an override header
        if ( sendCtx.overrides ) {
            payload.overrides = sendCtx.overrides;
        }
        var warn = function(msg) {
            if (envIsDev) {
                try { console.warn('[FormValidator][swap] form `#'+ id +'`: '+ msg); } catch (e) {}
            }
        };
        // dev toolbar
        try {
            if ( gina && envIsDev && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                if (parsed.data) window.ginaToolbar.update('data-xhr', parsed.data);
                if (parsed.view) window.ginaToolbar.update('view-xhr', parsed.view);
            }
        } catch (toolbarErr) {}

        // #gh76 slice 3 — out-of-band elements first (htmx order: before `select`, before
        // the main swap), gated on the attribute appearing in the answer so an oob-free
        // answer pays nothing and stays byte-identical. `content` keeps the RAW answer;
        // `remainder` is what is left once the oob elements are out.
        if ( typeof(result.content) == 'string' && result.content.indexOf('data-gina-swap-oob') > -1 ) {
            var oobRun = applyOobSwaps(parsed.doc, { $target: $target, id: id, hFormIsRequired: hFormIsRequired, gina: gina });
            warnOobRefusals(id, oobRun.list);
            payload.oob       = oobRun.list;
            payload.remainder = parsed.doc.body.innerHTML;
            if ( oobRun.rebindSelf ) sendCtx.rebindSelf = true;
        }

        if ( strategy === 'textContent' ) {
            // htmx: the raw answer, not parsed as HTML — but never the out-of-band elements,
            // which are consumed transport (#gh76 slice 3): once the gate fired, `remainder`
            // IS the answer without them. Below the gate this is the raw answer, unchanged.
            content = ( typeof(payload.remainder) == 'string' ) ? payload.remainder : result.content;
        } else if ( sendCtx.select ) {
            try {
                $nodes = parsed.doc.querySelectorAll(sendCtx.select);
            } catch (selErr) {
                $nodes = [];
            }
            if ( !$nodes.length ) {
                warn('`data-gina-form-select` matched nothing in the answer (`'+ sendCtx.select +'`) — nothing swapped');
                return payload;
            }
            content = '';
            for (var n = 0, nLen = $nodes.length; n < nLen; ++n) {
                content += $nodes[n].outerHTML;
            }
        } else {
            content = parsed.doc.body.innerHTML;
        }

        attached = ( typeof($el.isConnected) == 'boolean' ) ? $el.isConnected : document.contains($el);
        if ( !attached ) {
            warn('the target captured at submit (`'+ sendCtx.targetAttr +'`) is no longer in the document — nothing swapped');
            return payload;
        }

        if ( strategy !== 'none' ) {
            var beforeDetail = { target: $el, content: content, strategy: strategy, select: sendCtx.select };
            if ( sendCtx.overrides ) {
                beforeDetail.overrides = sendCtx.overrides;
            }
            evt = triggerEvent(gina, $target, 'beforeswap.' + id, beforeDetail);
            if ( evt && evt.defaultPrevented ) {
                warn('the swap was cancelled by a `beforeswap` listener');
                return payload;
            }
            if ( evt && evt.detail && typeof(evt.detail.content) == 'string' ) {
                content = evt.detail.content;
            }
        }

        detachesForm = ( strategy === 'outerHTML' || strategy === 'delete' ) && ( $el === $target || $el.contains($target) );

        switch (strategy) {
            case 'innerHTML':
                $el.innerHTML = content;
                $scope = $el;
                break;
            case 'outerHTML':
                $scope = $el.parentNode;
                $el.outerHTML = content;
                break;
            case 'textContent':
                $el.textContent = content;
                break;
            case 'beforebegin':
                $scope = $el.parentNode;
                $el.insertAdjacentHTML('beforebegin', content);
                break;
            case 'afterbegin':
                $el.insertAdjacentHTML('afterbegin', content);
                $scope = $el;
                break;
            case 'beforeend':
                $el.insertAdjacentHTML('beforeend', content);
                $scope = $el;
                break;
            case 'afterend':
                $scope = $el.parentNode;
                $el.insertAdjacentHTML('afterend', content);
                break;
            case 'delete':
                if ( $el.parentNode ) $el.parentNode.removeChild($el);
                break;
            case 'none':
                break;
        }
        payload.swapped = ( strategy !== 'none' );

        if ( $scope && typeof($scope.getElementsByTagName) == 'function' ) {
            bindRegion($scope, { deferFormId: ( detachesForm ) ? id : null });
        }
        sendCtx.rebindSelf = sendCtx.rebindSelf || detachesForm;

        if ( strategy !== 'none' ) {
            triggerEvent(gina, $target, 'afterswap.' + id, { target: $el, strategy: strategy, swapped: payload.swapped });
            if (hFormIsRequired)
                triggerEvent(gina, $target, 'afterswap.' + id + '.hform', { target: $el, strategy: strategy, swapped: payload.swapped });
        }
        return payload;
    }

    /**
     * finalizeSelfReplacement
     *
     * #gh76 slice 2 — after a swap that replaced or removed the submitting form and after
     * its events were delivered: retire the stale registry entry (its element left the
     * document) and bind the same-id replacement when the answer carried one and it opts
     * in (#B549).
     *
     * @param {HTMLFormElement} $oldForm - the submitting form element
     * @param {string} id - its id
     *
     * @returns {undefined}
     *
     * @example
     * finalizeSelfReplacement($target, id);
     */
    var finalizeSelfReplacement = function($oldForm, id) {
        var $new = document.getElementById(id);
        var oldAttached = ( typeof($oldForm.isConnected) == 'boolean' ) ? $oldForm.isConnected : document.contains($oldForm);
        if ( !oldAttached ) {
            try {
                destroy(id);
            } catch (destroyErr) {
                delete instance.$forms[id];
            }
        }
        if ( $new && $new !== $oldForm && /^FORM$/i.test($new.tagName) && isFormOptedIn($new, local.rules) ) {
            validateFormById.call(instance, id);
        }
    }

    /**
     * #B549 — does the page opt this form into the validator?
     *
     * The boot scan binds a `<form>` ONLY when the markup asks for it: a
     * `data-gina-form-*` attribute (`data-gina-form-rule`, the submit event
     * handlers, submit-method/action overrides, upload staging…), an EXISTING id
     * naming a registered rule (`-` read as `.`), or a virtual `gina-upload-*` id.
     * Anything else is left untouched — no minted id, no `$forms` entry, no submit
     * proxy — so a plain form on a rules-bearing page keeps its native submit, as
     * the guide states. Explicit `validateFormById()` / `getFormById()` calls are
     * not gated: the call is the opt-in.
     *
     * @private
     * @param {HTMLFormElement} $form
     * @param {object} rules - the registered rule sets, keyed by dotted name
     * @returns {boolean}
     * @example
     * isFormOptedIn(document.querySelector('form[data-gina-form-rule]'), gina.forms.rules); // true
     * isFormOptedIn(document.querySelector('form[action="/login"]'), gina.forms.rules);     // false — bare
     */
    function isFormOptedIn($form, rules) {
        if ( !$form || typeof($form.getAttribute) != 'function' ) {
            return false;
        }
        var existingId = $form.getAttribute('id');
        if ( existingId && /^gina\-upload/i.test(existingId) ) {
            return true;
        }
        if ( existingId && rules && typeof(rules[existingId.replace(/\-/g, '.')]) != 'undefined' ) {
            return true;
        }
        var attrs = $form.attributes;
        for (var a = 0, aLen = (attrs) ? attrs.length : 0; a < aLen; ++a) {
            if ( /^data-gina-form-/i.test(attrs[a].name) ) {
                return true;
            }
        }
        return false;
    }

    /**
     * validateFormById
     *
     * @param {string} formId
     * @param {object} [customRule]
     *
     * @returns {object} $form
     *
     * @throws {Error} When `formId` resolves via document.getElementById to a non-FORM
     *                 element (e.g. a sibling <p id="X"> / <div id="X"> sharing the id
     *                 with a later-loaded <form id="X">). Surfaces the collision instead
     *                 of crashing later inside bindForm with a cryptic
     *                 `Cannot read properties of undefined (reading 'length')`.
     * */
    var validateFormById = function(formId, customRule) {
        var $form = null
            , _id = formId
            , rules = ( typeof(local.rules.count() > 0 ) ) ? local.rules : instance.rules
            , $target = null
        ;

        if ( !instance['$forms'] ) {
            throw new Error('`$forms` collection not found')
        }
        // Return existing when available
        if ( typeof(_id) != 'undefined' && typeof(instance.$forms[_id]) != 'undefined' ) {
            return instance.$forms[_id];
        }

        if ( typeof(_id) == 'undefined' ) {
            if ( typeof(this.id) != 'undefined' && this.id != '' && this.id != null ) {
                _id = this.id
            } else {
                throw new Error('[ FormValidator::validateFormById(formId, customRule) ] `formId` is missing')
            }
        }

        if ( typeof(_id) == 'string') {
            _id = _id.replace(/\#/, '')
        } else if ( typeof(_id) == 'object' && !Array.isArray(_id) ) { // weird exception

            $target = _id.form;
            _id = $target.getAttribute('id') || 'form.'+uuid();

            $target.setAttribute('id', _id);// just in case

        } else {
            throw new Error('[ FormValidator::validateFormById(formId[, customRule]) ] `formId` should be a `string`');
        }

        checkForDuplicateForm(_id);

        if ( typeof(this.$forms) != 'undefined' && typeof(instance['$forms'][_id]) != 'undefined' ) {
            $form   = this.$forms[_id] = instance['$forms'][_id];
        } else { // binding a form out of context (outside of the main instance)
            $target             = document.getElementById(_id);

            // validateFormById was designed for FORM elements. getElementById
            // returns the first matching element regardless of tag, so a sibling
            // <p id="X"> / <div id="X"> / etc. wins over a later-loaded
            // <form id="X">. Surface the collision instead of crashing later
            // inside bindForm with a cryptic
            // `Cannot read properties of undefined (reading 'length')`.
            if ( $target && !($target instanceof HTMLFormElement) ) {
                throw new Error(
                    '[ FormValidator::validateFormById(formId) ] `' + _id + '` resolves to <'
                    + $target.tagName + '>, not a FORM. A non-FORM element shares the same id as '
                    + 'the target form — rename one of them so the id is unique.'
                );
            }

            $validator.id           = _id;
            $validator.target       = $target;

            $form = this.$forms[_id] = instance.$forms[_id] = merge({}, $validator);

            var rule    = null;
            if ( typeof(customRule) == 'undefined') {
                // #B128 — attribute-first: an injected form carrying `data-gina-form-rule`
                // (the popin bind path calls validateFormById with no customRule) must
                // resolve by the attribute's dotted name — the id-derived name stays the
                // fallback for attribute-less forms whose id names the rule. The old shape
                // read the attribute only when `rules` was undefined — unreachable on a
                // rules-bearing page (and its inner `rules` recheck was false by
                // construction, so that branch could only ever throw): the id-derived
                // lookup missed, bindForm re-resolved by id, `$form.rules` bound `{}`,
                // and the live-check gate stamped the form
                // `data-gina-form-live-check-enabled="false"` while the submit handler
                // independently re-read the attribute and succeeded.
                // was: rule = _id.replace(/\-/g, '.'); then the attribute behind an
                // unreachable `else if` ending in a dead throw.
                if ( typeof($form.target) != 'undefined' && $form.target !== null && $form.target.getAttribute('data-gina-form-rule') ) {
                    rule = $form.target.getAttribute('data-gina-form-rule').replace(/\-|\//g, '.');
                } else {
                    rule = _id.replace(/\-/g, '.');
                }

                if ( typeof(rules) != 'undefined' ) {
                    $form['rule'] = customRule = getRuleObjByName(rule)
                } // no else to allow form without any rule
            } else {
                rule = customRule.replace(/\-|\//g, '.');

                if ( typeof(rules) != 'undefined' ) {
                    $form['rule'] = getRuleObjByName(rule)
                } else {
                    throw new Error('[ FormValidator::validateFormById(formId, customRule) ] `'+customRule+'` is not a valid rule')
                }
            }

            if ( $target && typeof(this.isPopinContext) != 'undefined' && /true/i.test(this.isPopinContext) ) {
                $target.isPopinContext = this.isPopinContext;
            }

            if ($target && !$form.binded)
                bindForm($target, rule);
        }



        if (!$form) throw new Error('[ FormValidator::validateFormById(formId, customRule) ] `'+_id+'` not found');

        return $form || null;

    }

    /**
     * #B319 — one-shot exemption raised while the framework moves focus to the
     * first invalid field to DELIVER a refused submit's answer (the #B246/#B308
     * display-only reveal, and the `validate.<id>` failure branch). `.focus()`
     * dispatches `focusin` synchronously, so without this flag that dispatch
     * re-enters the live-check listener whose `refreshWarning` call sees the
     * field is by then the active element and hides the very message the answer
     * just rendered (#B312: the message IS the answer). The focusin arm skips
     * the downgrade while the flag is up; both focus sites clear it on every
     * exit, so the user's next interaction — typing, refocusing — re-engages
     * the deliberate mid-typing suppression untouched.
     *
     * @private
     * @type {boolean}
     */
    var isAnswerFocusInProgress = false;

    /**
     * #B387 — the asynchronous continuation of the #B319 exemption above.
     *
     * The answer's own focus move makes the answered field the active element,
     * and BOTH display refreshers read "active element" as "the user is editing
     * this field" and soften/hide the committed message:
     *   - `refreshWarning`'s error->warning downgrade appends `hidden`;
     *   - `handleErrorsDisplay`'s refresh branch re-creates the message born-hidden.
     * The one-shot flag above only covers the SYNCHRONOUS focusin dispatched
     * inside `.focus()`; a validation completion firing LATER in the same
     * cascade (a live-check waiter woken by the reveal pass's deferred release,
     * or the trailing silent global re-validation) runs after the `finally`
     * cleared it — and re-hid the very message the answer had just rendered.
     *
     * This slot records WHICH field currently holds an answer-placed focus, so
     * the two hide sites can tell answer-placed focus from user-placed focus,
     * for ANY caller, however late. A single slot is exact: only one active
     * element exists. Released on the first genuine user interaction (any
     * trusted native event reaching a form proxy while the one-shot flag is
     * down), so the deliberate mid-typing suppression re-engages the moment
     * the user actually edits.
     *
     * @private
     * @type {object|null} `{ formId, elName }` while an answer-placed focus is live, else `null`
     */
    var answerFocusHold = null;

    /**
     * #B387 — does `answerFocusHold` name this exact field?
     *
     * @private
     * @param {string} formId - owning form id
     * @param {string} elName - field name
     * @returns {boolean} true while the answer-placed focus is live on this field
     */
    var isAnswerFocusHeldFor = function(formId, elName) {
        return ( answerFocusHold
            && answerFocusHold.formId === formId
            && answerFocusHold.elName === elName ) ? true : false;
    };

    /**
     * #B387 — release the hold on the first genuine user interaction.
     *
     * Trusted-only: framework-internal `triggerEvent` dispatches are untrusted
     * CustomEvents and must not release it. The `isAnswerFocusInProgress`
     * guard keeps the answer's OWN synchronous focusin (trusted — the UA
     * generates it inside `.focus()`) from releasing the hold it is part of
     * delivering.
     *
     * @private
     * @param {object} event - the native event reaching a form proxy handler
     * @returns {void}
     */
    var releaseAnswerFocusHold = function(event) {
        if ( !answerFocusHold ) {
            return;
        }
        if ( event && event.isTrusted && !isAnswerFocusInProgress ) {
            answerFocusHold = null;
        }
    };

    var refreshWarning = function($el) {
        var formId = $el.form.id || $el.form.getAttribute('id');
        var elName = $el.name || $el.form.getAttribute('name');
        var currentElName = document.activeElement.name;
        if ( /^true$/i.test(instance.$forms[formId].isValidating) ) {
            return;
        }

        var $parent                 = $el.parentNode
            , isErrorMessageHidden  = false
            ,  $children            = $parent.getElementsByTagName('div')
        ;

        if ( /form\-item\-warning/.test($parent.className) && currentElName != elName ) {
            $parent.className = $parent.className.replace(/form\-item\-warning/, 'form-item-error');

        }
        // #B387 — `currentElName == elName` reads "the user is editing this
        // field", but the ANSWER's own focus move (#B319) also makes the field
        // the active element — and unlike the synchronous focusin, the async
        // completion callers arrive after the one-shot flag is already down.
        // While the answer-focus hold names this field the focus is
        // answer-placed, not user-placed: keep the message the answer just
        // rendered.
        // was: else if (/form\-item\-error/.test($parent.className) && currentElName == elName ) {
        else if (
            /form\-item\-error/.test($parent.className) && currentElName == elName
            && !isAnswerFocusHeldFor(formId, elName)
        ) {
            $parent.className = $parent.className.replace(/form\-item\-error/, 'form-item-warning');
            isErrorMessageHidden = true;
        }

        // Fixed on 2025-03-16
        if (
            /^true$/i.test(instance.$forms[formId].isValidating)
            && !isErrorMessageHidden
        ) {
            return;
        }


        for (var c = 0, cLen = $children.length; c<cLen; ++c) {
            if ( /form\-item\-error\-message/.test($children[c].className) ) {
                if (isErrorMessageHidden) {
                    // hide error messages
                    $children[c].className = $children[c].className +' hidden';
                    // #A11Y5 — this hide fires when the field regains focus, and it does not
                    // touch aria-invalid: a committed error stays asserted while its message
                    // would otherwise leave the a11y tree. Clip it instead.
                    clipErrorMessage($children[c]);
                } else {
                    // display error messages
                    $children[c].className = $children[c].className.replace(/(\s+hidden|hidden)/, '');
                    revealErrorMessage($children[c]);
                }
                break
            }
        }
    }

    /**
     * #A11Y2 — create (or recover) a form's visually-hidden polite status region WITHOUT
     * writing to it. Split out of announceA11yError so the region can exist LONG before the
     * first error: a region that is inserted and populated in the same tick reaches assistive
     * tech as a single mutation batch, which is commonly never spoken, so the very first
     * announcement per form — the one that matters most — was the one most likely lost.
     * bindForm calls this at bind time, which is what makes that first error audible.
     *
     * The region is a CHILD OF THE FORM deliberately. A popin renders its form inside a native
     * `<dialog>` opened with showModal(), which leaves everything outside the top layer inert;
     * a body-level region would sit in that inert subtree and go unspoken for exactly the forms
     * that live in popins. Keeping it inside the form keeps it inside the dialog. The price is
     * that a subtree replacement (a popin re-render's `innerHTML =`, or a nav fragment swap)
     * destroys it — hence create-OR-RECOVER, and hence the deferred first write in
     * announceA11yError, which is what stops a recovery from silently repeating the defect.
     *
     * The bookkeeping flag lives on the element rather than in a module-scope map so it dies
     * WITH the region: a destroyed region leaves no stale entry behind, and no form id keeps
     * an unbounded map alive. Browser-only, like readCsrfCookie — this engine is shared with
     * the server form-body path, which has no document.
     *
     * @inner
     * @param {object} $form - the HTMLFormElement the region belongs to
     * @returns {object|null} the live-region element, or null outside a browser document
     * @example
     * // at bind time: the region is in the a11y tree before any error can occur
     * ensureA11yLiveRegion($form.target);
     */
    var ensureA11yLiveRegion = function($form) {
        if ( !$form ) return null;
        if ( typeof(document) === 'undefined' || !document || typeof(document.getElementById) !== 'function' ) {
            return null;
        }
        var _fid    = ( typeof($form.id) != 'undefined' && $form.id ) ? $form.id : ( $form.getAttribute('id') || 'form' );
        var _liveId = 'gina-aria-live-' + _fid;
        var _live   = document.getElementById(_liveId);
        if ( !_live ) {
            _live = document.createElement('div');
            _live.id = _liveId;
            _live.setAttribute('role', 'status');
            _live.setAttribute('aria-live', 'polite');
            _live.setAttribute('aria-atomic', 'true');
            _live.className = 'gina-visually-hidden';
            _live.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;';
            _live.ginaA11yFresh = true;
            $form.appendChild(_live);
        } else if ( _live.parentNode !== $form ) {
            // Same id, different form node — a re-render replaced the form, or two forms share
            // an id. Re-home it so the region always sits inside the form that announces, which
            // is the property the inert reasoning above depends on; a move is a fresh insertion.
            _live.ginaA11yFresh = true;
            $form.appendChild(_live);
        }
        return _live;
    };

    /**
     * #A11Y1 (slice 4) — announce a blur-time committed error through the region created at
     * bind time. A CSS :user-invalid display toggle is not reliably announced by screen
     * readers, and on blur the field has lost focus so its own aria-invalid /
     * aria-errormessage are not re-read; the polite region decouples the announcement
     * from visual display. Submit-time errors use focus (see onValidate), not this region.
     *
     * #A11Y2 — when the region had to be created (or re-homed) HERE rather than at bind time,
     * the insertion and this write would land in the same tick and likely never be spoken, so
     * that first write is deferred by one macrotask. Only the fresh case defers; an already
     * bound region writes synchronously, exactly as before. While a deferred write is pending
     * a later call replaces the pending text, so the LATEST error wins and a stale first
     * message can never land on top of it. The timer re-enters this function, which then takes
     * the synchronous branch — keeping exactly ONE textContent write site.
     *
     * @param {object} $form - the HTMLFormElement the region belongs to
     * @param {string} text - the error text to announce
     * @returns {object|null} the live-region element, or null when nothing was announced
     * @example
     * announceA11yError($form, 'This field is required');
     */
    var announceA11yError = function($form, text) {
        if ( !$form || !text ) return null;
        var _live = ensureA11yLiveRegion($form);
        if ( !_live ) return null;
        if ( _live.ginaA11yFresh ) {
            _live.ginaA11yPending = text;
            if ( !_live.ginaA11yTimer ) {
                _live.ginaA11yTimer = setTimeout(function() {
                    _live.ginaA11yTimer = null;
                    _live.ginaA11yFresh = false;
                    announceA11yError($form, _live.ginaA11yPending);
                }, 0);
            }
            return _live;
        }
        text = a11yDistinctText(_live, text);
        _live.textContent = text;
        return _live;
    };

    /**
     * #B178 — announcement text for a field's error container.
     * The container renders one `<p>` per rule message; visually they stack as
     * blocks, but `textContent` concatenates them with NO separator, so an
     * aria-live announcement read multiple messages as one run-on string.
     * Joins the per-message texts with '. ' instead; falls back to the raw
     * `textContent` when the container has no `<p>` children.
     * @inner
     * @param {object} $err - the error-message container element
     * @returns {string} announcement text
     */
    var getA11yAnnounceText = function($err) {
        var $msgs = $err.getElementsByTagName('p');
        if ( !$msgs.length ) {
            return $err.textContent;
        }
        var parts = [];
        for (var m = 0, mLen = $msgs.length; m < mLen; ++m) {
            parts.push($msgs[m].textContent);
        }
        return parts.join('. ');
    };

    /**
     * A11Y_LABELS — English defaults for gina's own accessibility status strings.
     *
     * Deliberately separate from `setErrorLabels`, which owns per-culture overrides
     * for *rule* error labels and is keyed by rule name. These are framework-authored
     * announcements about what gina is doing, so they need a home of their own.
     *
     * `%s` in a value is replaced with a runtime detail (currently the file name);
     * it follows the same placeholder convention the rule error labels already use,
     * so a translation keeps control of where the detail lands in the sentence.
     *
     * @constant {object}
     * @inner
     */
    var A11Y_LABELS = {
        submitting      : 'Submitting…',
        // #A11Y7/U2 — staged uploads announce only their TRANSITIONS (start and
        // success), never per-tick progress: `aria-live="polite"` coalesces but does
        // not throttle, and one announcement per onprogress event would bury every
        // other message on the page. There is deliberately NO `uploadError` key —
        // the error path announces the server's own message instead (#A11Y7/U3), and
        // a generic second write in the same beat would clobber it (see the rationale
        // on `releaseSubmitA11y`).
        uploadStarted   : 'Upload started',
        uploadComplete  : 'Upload complete',
        // #A11Y7/U5 — spoken when a staged file's reset/delete control removes it.
        fileRemoved     : '%s removed',
        // #B724 (gh#83 part 1) — the visible text for a status-0 XHR settle. It fires for
        // a true transport failure AND for a reverse-proxy 413 arriving mid-send over
        // HTTP/2 or a navigation that aborted the request — both of which DID reach the
        // server. "did not complete" is honest for all three; the old "did not reach the
        // server" was false for the latter two. Resolved through a11yLabel() so a project
        // can translate it, which the hardcoded literal could not.
        transportError  : 'Transport failure: the request did not complete',
        // #B726 (gh#83 part 3) — spoken once when a submit waits for one of its form's staged
        // uploads to finish; the submit is sent when the last of them settles.
        uploadPending   : 'Waiting for the upload to finish…',
        // #B1094 — a selection that a staged input refuses before any request (see
        // refuseStagedSelection): written into the input's error slot and announced. A refusal has
        // no server message to announce, so unlike a staging error it needs a string of its own.
        // `%s` is the names of the refused files.
        uploadNotSent   : '%s was not uploaded',
        // The client checks (refuseStagedSelection): files refused before staging because the
        // input's `accept` excludes their type, or because they are over its
        // `data-gina-form-upload-max-size`. Written and announced as `uploadNotSent` is, one line
        // per reason; `%s` is the names of the files refused for that reason.
        uploadTypeRefused   : '%s was not uploaded: this type of file is not accepted',
        uploadSizeRefused   : '%s was not uploaded: the file is too large'
    };

    /**
     * a11yLabel — resolve one accessibility status string.
     *
     * Follows the same philosophy `setErrorLabels` documents: an English default
     * ships inline and fills anything the project does not translate. A project
     * overrides by assigning `gina.config.a11y`, typically once at boot keyed off
     * the negotiated culture.
     *
     * @param   {string} key - Label key, e.g. `submitting`.
     * @returns {string} the project's override when it supplies a non-empty string,
     *                   otherwise the English default (empty string for unknown keys).
     *
     * @example
     * // project side, once at boot:
     * gina.config.a11y = { submitting: 'Envoi…' };
     *
     * @inner
     */
    var a11yLabel = function(key) {
        var _over = ( typeof(gina) != 'undefined' && gina && gina.config && gina.config.a11y )
            ? gina.config.a11y
            : null;
        if ( _over && typeof(_over[key]) == 'string' && _over[key] ) {
            return _over[key];
        }
        return A11Y_LABELS[key] || '';
    };

    // #B724 (gh#83 part 1) — track page unload once, at module load. A status-0 XHR
    // settle during a navigation (the browser aborts in-flight requests as the page tears
    // down) is an abort, not a transport failure; the flag lets the status-0 arm tag the
    // result `reason: 'unload'` so a consumer's submit-error handler can distinguish it.
    var _pageIsUnloading = false;
    if ( typeof(window) != 'undefined' && window.addEventListener ) {
        window.addEventListener('pagehide', function() { _pageIsUnloading = true; }, true);
        // #B728 — a page restored from the back-forward cache keeps its JS state, so the flag the
        // `pagehide` above set would still be true and every later status-0 settle would be tagged
        // `unload`. The `pageshow` that restores the page ends that unload.
        window.addEventListener('pageshow', function() { _pageIsUnloading = false; }, true);
    }

    /**
     * announceA11yStatus — announce a non-error status through the form's region.
     *
     * The region #A11Y2 stands up at bind time is `role="status" aria-live="polite"`,
     * i.e. already a status channel rather than an error-only one — so submit progress
     * rides that same element instead of a second region competing with it. Kept as a
     * named delegate purely so call sites read as status, not as errors.
     *
     * @param   {object} $form - form target (HTMLFormElement), not the form instance.
     * @param   {string} text  - resolved, human-readable status text.
     * @returns {object|null} the live region, or null when it could not be resolved.
     *
     * @example
     * announceA11yStatus($myForm, 'Envoi…');
     *
     * @inner
     */
    var announceA11yStatus = function($form, text) {
        return announceA11yError($form, text);
    };

    /**
     * a11yDistinctText — make a repeated announcement observably new.
     *
     * An `aria-live="polite"` region is announced when its content CHANGES, so re-writing
     * byte-identical text is commonly not spoken at all. That is the normal case for a
     * validation message: blurring a field that still fails the same rule produces exactly
     * the same string, and the user heard nothing the second time. Appending a no-break
     * space makes the node's content differ while leaving what is read out unchanged, and
     * it self-cancels — the next identical announcement compares against the suffixed text,
     * differs, and writes the clean string again.
     *
     * Lives outside `announceA11yError` deliberately: that function sits inside a fixed
     * character window asserted by a source pin, and the rationale above does not fit in it.
     *
     * ⚠️ Unverified: that a screen reader actually re-announces as a result. The string
     * demonstrably changes; no assistive-technology pass has been run to confirm the effect.
     *
     * @param   {object} $live - the live region node.
     * @param   {string} text  - the announcement about to be written.
     * @returns {string} `text`, suffixed only when it would otherwise be a no-op write.
     *
     * @example
     * var next = a11yDistinctText($region, 'This field is required');
     *
     * @inner
     */
    var a11yDistinctText = function($live, text) {
        if ( !$live || typeof(text) != 'string' ) {
            return text;
        }
        return ( $live.textContent === text ) ? text + ' ' : text;
    };

    /**
     * ERR_MSG_CLIP — inline declarations that hide an element from VIEW while leaving it
     * in the accessibility tree.
     *
     * `display` carries `!important` because gina's own `.hidden` helper is
     * `display: none !important`, and an inline `!important` is what outranks it (measured:
     * a plain inline `display:block` loses to it). The class is deliberately left in place
     * so consumer CSS keyed on `.hidden` keeps matching.
     *
     * @constant {string}
     * @inner
     */
    var ERR_MSG_CLIP = 'display:block !important;position:absolute;width:1px;height:1px;'
        + 'margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;';

    /**
     * clipErrorMessage — hide a validation message visually, but keep it reachable.
     *
     * `.hidden` is `display: none !important`, which removes the node from the
     * accessibility tree outright. That is the wrong tool wherever `aria-invalid="true"`
     * stays asserted on the field, because the `aria-errormessage` association then points
     * assistive tech at a target it cannot resolve — the field is announced invalid with no
     * retrievable reason. Both hide paths that can coexist with an asserted `aria-invalid`
     * (the focus-driven hide in `refreshWarning`, and the refresh re-create) clip instead.
     *
     * gina creates and owns this element, so replacing `style.cssText` wholesale is safe.
     *
     * @param   {object} $err - the `form-item-error-message` element.
     * @returns {boolean} true when the clip was applied.
     *
     * @example
     * clipErrorMessage($someMessageDiv);
     *
     * @inner
     */
    var clipErrorMessage = function($err) {
        if ( !$err || typeof($err.style) == 'undefined' || !$err.style ) {
            return false;
        }
        $err.style.cssText = ERR_MSG_CLIP;
        return true;
    };

    /**
     * revealErrorMessage — undo `clipErrorMessage`, restoring normal visual flow.
     *
     * @param   {object} $err - the `form-item-error-message` element.
     * @returns {boolean} true when the clip was cleared.
     *
     * @example
     * revealErrorMessage($someMessageDiv);
     *
     * @inner
     */
    var revealErrorMessage = function($err) {
        if ( !$err || typeof($err.style) == 'undefined' || !$err.style ) {
            return false;
        }
        $err.style.cssText = '';
        return true;
    };

    /**
     * hasPaintableTwin — does another control of the same name exist that CAN receive
     * the error paint? (#B510)
     *
     * A BARE hidden control (`type=hidden`, not sitting in a `form-item-wrapper`) can never
     * receive the error-message node nor the `aria-invalid` state: every paint gate in
     * `handleErrorsDisplay` skips it. When the same name is also carried by a control that
     * can be painted — the recommended shape for a control that must render disabled yet
     * still post, i.e. a visible control plus a hidden twin with rule `"exclude": false` —
     * the bare hidden one must not consume the error, or the visible twin is never reached.
     * A bare hidden twin does not count as paintable; a wrapped hidden one does (its message
     * is inserted after the wrapper).
     *
     * @param {object} $form - the HTMLFormElement being walked
     * @param {object} $el - the bare hidden control under consideration
     * @returns {boolean} true when at least one other same-named control can be painted
     *
     * @inner
     */
    var hasPaintableTwin = function($form, $el) {
        var name = $el.name;
        if (!name) return false;
        for (var t = 0, tLen = $form.length; t<tLen; ++t) {
            var $other = $form[t];
            if ( $other === $el || $other.name != name ) continue;
            // a bare hidden twin cannot be painted either
            if ( $other.type == 'hidden' && !/form\-item\-wrapper$/.test($other.parentNode.className) ) continue;
            return true;
        }
        return false;
    };

    /**
     * handleErrorsDisplay
     * Attention: if you are going to handle errors display by hand, set data to `null` to prevent Toolbar refresh with empty data
     *
     * #A11Y1 — besides toggling `form-item-error` / `form-item-warning` and the error-message div,
     * this reflects each managed field's committed validity into `aria-invalid` ("true" on a
     * committed error, "false" when valid — mirroring the native ValidityState where the field has
     * native HTML constraints so it agrees with `:user-invalid`). Soft live-check warnings are not asserted.
     *
     * #B510 — a bare hidden control (no `form-item-wrapper`) is not a paint target when another
     * control of the same name can be painted; see `hasPaintableTwin`.
     * @param {object} $form - Target (HTMLFormElement)
     * @param {object} errors
     * @param {object|null} data
     * @param {string|null} [fieldName] - restricts the pass to one field (the per-field / live-check path)
     * @param {boolean} [isSubmitTriggerLeftToFormPass=false] - #B922: the caller's whole-form pass writes the
     *   submit trigger, so a field without errors does not mark the form ready here
     * @returns {void}
     *
     * @example
     * // a live-check field pass that found no error; the whole-form pass that follows writes the trigger
     * handleErrorsDisplay($formNode, {}, result.data, 'email', true);
     *
     * @inner
     */
    var liveCheckErrors = {}; // Per Form & Per Element
    var handleErrorsDisplay = function($form, errors, data, fieldName, isSubmitTriggerLeftToFormPass) {

        // Toolbar errors display
        if ( envIsDev )
            var formsErrors = null;

        var errorClass  = 'form-item-error' // by default
            , isWarning = false
        ;
        // catch reset
        if (
            typeof($form.dataset.ginaFormIsResetting) != 'undefined'
            && /^(true)$/i.test($form.dataset.ginaFormIsResetting)
        ) {
            errors = {};
            liveCheckErrors = {};
            // restore default
            $form.dataset.ginaFormIsResetting = false;
        } else {
            // Live check enabled ?
            if (
                /^(true)$/i.test($form.dataset.ginaFormLiveCheckEnabled)
                && typeof(fieldName) != 'undefined'
            ) {
                var formId = ( typeof($form.id) != 'string' ) ? $form.getAttribute('id') : $form.id;
                if ( typeof(liveCheckErrors[formId]) == 'undefined') {
                    liveCheckErrors[formId] = {};
                }
                if (errors && errors.count() > 0) {
                    // reset field name
                    liveCheckErrors[formId][fieldName] = {};
                    // override
                    liveCheckErrors[formId][fieldName] = merge(errors[fieldName], liveCheckErrors[formId][fieldName]);
                    if (liveCheckErrors[formId][fieldName].count() == 0) {
                        delete liveCheckErrors[formId][fieldName]
                    }
                    errors = liveCheckErrors[formId];
                    // only if the form has not been sent yet
                    if (
                        !instance.$forms[formId].sent
                        ||
                        instance.$forms[formId].isValidating
                    ) {
                        isWarning = true;
                        // Fixed on 2025-03-16
                        var lastFocused = instance.$forms[formId].lastFocused;
                        // console.debug('fieldName: '+ fieldName + '\nactiveElement: '+ document.activeElement.getAttribute('name') +'\nlastFocused: ', lastFocused);
                        if (
                            lastFocused.length > 0
                                && typeof(lastFocused[1]) != 'undefined'
                                && lastFocused[1].name == fieldName
                            ||
                            lastFocused.length > 0
                                && !lastFocused[1]
                                && document.activeElement.getAttribute('name') != lastFocused[0].name
                            ||
                            document.activeElement.getAttribute('name') != fieldName
                        ) {
                            isWarning = false;
                        }
                        // console.debug('isWarning: '+isWarning);
                    }
                } else {
                    if ( typeof(liveCheckErrors[formId][fieldName]) != 'undefined') {
                        delete liveCheckErrors[formId][fieldName];
                        if (
                            typeof(window.gina.validator.$forms[formId].errors) != 'undefined'
                            && typeof(window.gina.validator.$forms[formId].errors[fieldName]) != 'undefined'
                        ) {
                            delete window.gina.validator.$forms[formId].errors[fieldName];
                        }
                    }
                    if (
                        typeof(instance.$forms) != 'undefined'
                        && typeof(instance.$forms[formId]) != 'undefined'
                        && typeof(instance.$forms[formId].errors) != 'undefined'
                        && instance.$forms[formId].errors.count() == 0
                        ||
                        typeof(instance.$forms) != 'undefined'
                        && typeof(instance.$forms[formId]) != 'undefined'
                        && !instance.$forms[formId].errors
                    ) {
                        // update submit trigger state
                        // #B922 — unless the caller's whole-form pass writes it: there, the `true` of a
                        // field without errors reached the show branch, which clears native `disabled`,
                        // before that pass gated the form.
                        // was: updateSubmitTriggerState( $form, true );
                        if ( !isSubmitTriggerLeftToFormPass ) {
                            updateSubmitTriggerState( $form, true );
                        }
                    }

                    if ( typeof(liveCheckErrors[formId]) != 'undefined' && liveCheckErrors[formId].count() == 0 ) {
                        delete liveCheckErrors[formId]
                    } else {
                        errors = liveCheckErrors[formId];
                    }


                }
            }
        }


        var name    = null, errAttr = null;
        var $err    = null, $msg = null;
        var $el     = null, $parent = null, $target = null;
        var id      = $form.getAttribute('id');
        // TODO - Refacto on this may be done later since we are doing nothing with it
        data    = ( typeof(data) != 'undefined' ) ? data : {};

        for (var i = 0, len = $form.length; i<len; ++i) {

            $el     = $form[i];

            if (typeof(fieldName) != 'undefined' && fieldName != $el.name) continue;

            if ( /form\-item\-wrapper$/.test($el.parentNode.className) ) {
                $parent = $el.parentNode.parentNode;
                $target = $el.parentNode;
            } else {
                $parent = $el.parentNode;
                $target = $el;
            }

            name    = $el.getAttribute('name');
            errAttr = $el.getAttribute('data-gina-form-errors');

            if (!name) continue;

            // #B510 — a BARE hidden control (no form-item-wrapper) can never receive the
            // message node nor the aria state below (every paint gate skips `type=hidden`),
            // yet it used to consume the error: it took the box's error class and, on the
            // per-field path, the name-match exit at the end of this loop stopped the walk
            // on it — so a visible twin listed AFTER it (the disabled-control + hidden-twin
            // pattern) was never painted, and on a shared box the pre-marked class blocked
            // the twin's first-error branch too. Skip it when a paintable same-named control
            // exists; a LONE bare hidden keeps the former behaviour (box class, no message).
            if ( $target === $el && $el.type == 'hidden' && hasPaintableTwin($form, $el) ) {
                continue;
            }

            // #A11Y1 (slice 2) — detect a consumer-provided aria-errormessage association. When
            // present, the field already references its own error element, so we must NOT inject a
            // competing form-item-error-message div (aria-invalid alone exposes it). Any wire we add
            // ourselves is marked (data-gina-aria-errormessage) so it is not mistaken for a consumer's.
            var _ariaErrId         = $el.getAttribute('aria-errormessage');
            var _ginaOwnsErrMsg    = ( typeof($el.dataset) != 'undefined' && typeof($el.dataset.ginaAriaErrormessage) != 'undefined' ) ? true : false;
            var _hasConsumerErrMsg = ( _ariaErrId && !_ginaOwnsErrMsg ) ? true : false;

            if (
                errors
                && typeof(errors[name]) != 'undefined'
                && !/(form\-item\-error|form\-item\-warning)/.test($parent.className)
            ) {

                if (isWarning) {
                    // adding warning class
                    $parent.className += ($parent.className == '' ) ? 'form-item-warning' : ' form-item-warning';
                } else {
                    //$parent.className = $parent.className.replace(/(\s+form\-item\-warning|form\-item\-warning)/, '');
                    $parent.className += ($parent.className == '' ) ? 'form-item-error' : ' form-item-error';
                }
                $err = document.createElement('div');
                if (isWarning) {
                    //$err.setAttribute('class', 'form-item-error-message hidden');
                    $err.className = 'form-item-error-message hidden';
                } else {
                    //$err.setAttribute('class', 'form-item-error-message');
                    $err.className = 'form-item-error-message';
                }

                // #A11Y1 — reflect a committed invalid state into aria-invalid so any
                // aria-errormessage association on the field is exposed to assistive tech.
                // Soft (live-check) warnings while the field is still being edited are not
                // asserted — only committed errors (blur/submit) are.
                if ( !isWarning && $el.type != 'hidden' ) {
                    $el.setAttribute('aria-invalid', 'true');
                }

                // injecting error messages
                // #B178 — two rules can carry byte-identical message text (e.g. a
                // coercion paired with its validator); render each distinct text once.
                // Dev bookkeeping below still records every key.
                var _renderedMsgs = {};
                for (var e in errors[name]) {

                    if (e != 'stack' && typeof(_renderedMsgs[ errors[name][e] ]) == 'undefined') { // ignore stack for display
                        _renderedMsgs[ errors[name][e] ] = true;
                        $msg = document.createElement('p');
                        $msg.appendChild( document.createTextNode(errors[name][e]) );
                        $err.appendChild($msg);
                    }

                    if ( envIsDev ) {
                        if (!formsErrors) formsErrors = {};
                        if ( !formsErrors[ name ] )
                            formsErrors[ name ] = {};

                        formsErrors[ name ][e] = errors[name][e]
                    }
                }

                // #A11Y1 (slice 2) — skip the injected message div when the field already references
                // a consumer-provided error element; otherwise inject it and wire aria-errormessage
                // to it so assistive tech can resolve the message text.
                if ($target.type != 'hidden' && !_hasConsumerErrMsg) {
                    if ( !$el.getAttribute('aria-errormessage') || _ginaOwnsErrMsg ) {
                        $err.id = ('gina-errormessage-' + (id || 'form') + '-' + (name || 'field')).replace(/[^a-zA-Z0-9_-]+/g, '-');
                        $el.setAttribute('aria-errormessage', $err.id);
                        if ( typeof($el.dataset) != 'undefined' ) {
                            $el.dataset.ginaAriaErrormessage = 'true';
                        }
                    }
                    insertAfter($target, $err);
                }

                // #A11Y1 (slice 4) — announce a blur-time committed error through the form's polite
                // live region (submit-time errors use focus instead). Only on the per-field/blur path
                // (fieldName set) and only once focus has left the field; soft warnings are skipped.
                if (
                    !isWarning
                    && typeof(fieldName) != 'undefined'
                    && $err
                    && $el !== document.activeElement
                ) {
                    announceA11yError($form, getA11yAnnounceText($err));
                }

            } else if (
                errors
                    && typeof(errors[name]) == 'undefined'
                    && /(form\-item\-error|form\-item\-warning)/.test($parent.className)
                ||
                errors
                    && typeof(errors[name]) != 'undefined' && errors[name].count() == 0
                    && /(form\-item\-error|form\-item\-warning)/.test($parent.className)
            ) {
                // Fixed on 2025-03-10
                // targeted field must be the active element
                // if (
                //     document.activeElement.getAttribute('name') != fieldName
                //     && errors.count() > 0
                // ) {
                //     break
                // }
                console.debug('[handleErrorsDisplay] Resetting when not in error');
                // reset when not in error
                // remove child elements
                var $children = $parent.getElementsByTagName('div');
                for (var c = 0, cLen = $children.length; c<cLen; ++c) {
                    if ( /form\-item\-error\-message/.test($children[c].className) ) {
                        $children[c].parentElement.removeChild($children[c]);
                        break
                    }

                }

                $parent.className = $parent.className.replace(/(\s+form\-item\-error|form\-item\-error|\s+form\-item\-warning|form\-item\-warning)/, '');

                // #A11Y1 — field is valid per Gina; mirror the native ValidityState (where the
                // field has native HTML constraints) so aria-invalid never disagrees with the
                // :user-invalid styling already shown. Explicit "false" is a touched-and-valid signal.
                if ( $el.type != 'hidden' ) {
                    var _a11yNativeInvalid = ( $el.willValidate && $el.validity && !$el.validity.valid ) ? true : false;
                    $el.setAttribute('aria-invalid', _a11yNativeInvalid ? 'true' : 'false');
                }

                // #A11Y1 (slice 2) — the referenced div was just removed; drop the aria-errormessage
                // wire we own (a consumer-provided association, lacking our marker, is left intact).
                if ( typeof($el.dataset) != 'undefined' && typeof($el.dataset.ginaAriaErrormessage) != 'undefined' ) {
                    $el.removeAttribute('aria-errormessage');
                    delete $el.dataset.ginaAriaErrormessage;
                }

            } else if (
                errors.count() > 0
                && typeof(errors[name]) != 'undefined'
                && errAttr
            ) {
                // refreshing already displayed error on msg update
                var $divs = $parent.getElementsByTagName('div');
                for (var d = 0, dLen = $divs.length; d<dLen; ++d) {
                    // Fixed on 2025-03-05: className can have more than one !!
                    let foundMessage = $divs[d].className.match("form-item-error-message");
                    if (
                        foundMessage
                        && typeof(foundMessage.length) != 'undefined'
                        && foundMessage.length > 0
                    ) {

                        $divs[d].parentElement.removeChild($divs[d]);
                        $err = document.createElement('div');
                        // #livecheck — a field being typed in (the active element) surfaces only the
                        // soft form-item-warning border; its committed error message stays hidden until
                        // blur. This "refresh" re-create runs AFTER refreshWarning in the live-check
                        // global pass, so without this focus guard it re-shows the message mid-typing.
                        // On blur (field no longer active) the message is created shown (focusout commits).
                        // #B387 — same provenance refinement as refreshWarning's downgrade:
                        // an answer-placed focus (#B319) must not read as "being typed in",
                        // or this re-create clips the very message the answer delivered.
                        // was: ( document.activeElement && document.activeElement.name == name ) ?
                        $err.setAttribute('class', ( document.activeElement && document.activeElement.name == name && !isAnswerFocusHeldFor(id, name) ) ? 'form-item-error-message hidden' : 'form-item-error-message');
                        // #A11Y5 — the branch below re-asserts aria-invalid="true" on this same
                        // field, so when the message is hidden it must stay resolvable: clip it
                        // out of view rather than out of the accessibility tree. Reads the class
                        // just written instead of re-deriving the condition, so the ternary above
                        // stays exactly as pinned.
                        if ( /hidden/.test($err.className) ) {
                            clipErrorMessage($err);
                        }

                        // #A11Y1 (slice 2) — preserve the aria-errormessage wire we own across refresh.
                        if ( _ginaOwnsErrMsg && _ariaErrId ) {
                            $err.id = _ariaErrId;
                        }

                        // Fixed on 2025-03-09: className cleanup
                        if (
                            !isWarning
                            && /(\s+form\-item\-warning|form\-item\-warning)/.test($parent.className)
                        ) {
                            $parent.className = $parent.className.replace(/(\s+form\-item\-warning|form\-item\-warning)/, ' form-item-error');
                        }

                        // injecting error messages
                        // {
                        //     field: {
                        //         rule: errorMsg
                        //     }
                        // }
                        // #B178 — distinct-text dedup, parity with the first-error branch
                        var _renderedMsgs = {};
                        for (var e in errors[name]) {
                            if (e != 'stack' && typeof(_renderedMsgs[ errors[name][e] ]) == 'undefined') { // ignore stack for display (parity with the first-error branch, #B89)
                                _renderedMsgs[ errors[name][e] ] = true;
                                $msg = document.createElement('p');
                                $msg.appendChild( document.createTextNode(errors[name][e]) );
                                $err.appendChild($msg);
                            }

                            if ( envIsDev ) {
                                if (!formsErrors) formsErrors = {};
                                if ( !formsErrors[ name ] )
                                    formsErrors[ name ] = {};

                                formsErrors[ name ][e] = errors[name][e]
                            }
                        }

                        break;
                    }
                }

                if ($err && $target.type != 'hidden' && !_hasConsumerErrMsg) {
                    insertAfter($target, $err);
                }

                // #A11Y1 — the committed error persists on refresh; keep aria-invalid asserted.
                if ( !isWarning && $el.type != 'hidden' ) {
                    $el.setAttribute('aria-invalid', 'true');
                }

                // #B89 — re-announce the REFRESHED message through the live region. The
                // first-error branch announces, but this refresh branch rebuilt $err with a
                // NEW message (the value now fails a different rule, or a late setErrorLabels
                // overlay changed the label) and, without this, assistive tech kept announcing
                // the first message. Same guard as the first-error announce: committed (not
                // soft-warning) errors, per-field/blur path, once focus has left the field.
                // aria-live=polite + textContent-replace re-announces because the string changed.
                if (
                    !isWarning
                    && typeof(fieldName) != 'undefined'
                    && $err
                    && $el !== document.activeElement
                ) {
                    announceA11yError($form, getA11yAnnounceText($err));
                }
            }

            if (
                typeof(fieldName) != 'undefined'
                && fieldName === $el.name
            ) {
                break;
            }
        }


        var objCallback = null;
        if ( formsErrors ) {

            triggerEvent(gina, $form, 'error.' + id, errors)

            if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                // update toolbar
                if (!gina.forms.errors)
                    gina.forms.errors = {};

                objCallback = {
                    id      : id,
                    errors  : formsErrors
                };

                window.ginaToolbar.update('forms', objCallback);
            }
        } else if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar) { // reset toolbar form errors
            if (!gina.forms.errors)
                gina.forms.errors = {};

            objCallback = {
                id: id,
                errors: {}
            };
            if (isGFFCtx)
                window.ginaToolbar.update('forms', objCallback);
        }

        if (
            gina
            && isGFFCtx
            && envIsDev
            && instance.$forms[id].isSubmitting
            && /^true$/i.test(instance.$forms[id].isSubmitting)
            && typeof(window.ginaToolbar) != 'undefined'
            && window.ginaToolbar
            && data
        ) {

            try {
                // update toolbar
                window.ginaToolbar.update('data-xhr', data);

            } catch (err) {
                throw err
            }
        }

    }


    /**
     * Reset errors display
     *
     * @param {object|string} $formOrFormId [$formInstance|$formInstance.target|$formInstance.id]
     *
     * */
    var resetErrorsDisplay = function($formOrFormId) {
        var _id = null, $form = null;
        if ( typeof($formOrFormId) == 'undefined' && typeof(this.id) != 'undefined' ) {
            $formOrFormId = this.id;
        }
        if ( /^string$/i.test(typeof($formOrFormId)) ) {
            _id = $formOrFormId.replace(/\#/, '');
            $form = document.getElementById(_id);
        } else if ( $formOrFormId instanceof HTMLFormElement ) {
            $form = $formOrFormId
        } else if ( /^object$/i.test(typeof($formOrFormId)) ) {
            $form = $formOrFormId.target;
        }

        if (!$form) {
            throw new Error('[ FormValidator::resetErrorsDisplay([ formId | <form> ]) ] `'+$formOrFormId+'` not found')
        }

        // Resetting error display
        $form.dataset.ginaFormIsResetting = true;
        handleErrorsDisplay($form, {});


        return $form
    }

    /**
     * Reset fields
     * Restores each bound control to the value it had when the form was bound (a form-associated custom
     * element restores itself through its own `formResetCallback`, or keeps its value without one: see
     * below), then runs the one pass of a reset: the error display and the `errors` store are cleared,
     * nothing is painted, and the submit trigger is re-read (#B1037). With live check off, `resetFields()`
     * runs no pass; a master checkbox's timer reads the form once more, its group applied. While the values
     * are written the live check stays out of it (`isBeingReseted`, read by the live listeners), and
     * `resetCount` tells a pass already on its way that the form it was checking is gone. A control removed
     * from the page since the bind is skipped, and each control is looked for among the form's own, should
     * its id be shared (#B1036). A form-associated custom element restores itself through its own
     * `formResetCallback`, which the native reset gina cancels would have run: one without that callback
     * keeps its value, as a native reset leaves it, and a callback that throws is reported without stopping
     * the reset (#B1041). The callbacks run once every other control is restored, as a native reset runs
     * them, and a component no longer among the form's `elements` (moved into another form since the bind)
     * is left alone (#B1087). A submit waiting for a staged upload of the form (#B726) is dropped, so the
     * upload's settle replays nothing, and the busy state its gesture armed is released, unless a request of
     * the form's own is in flight (#B1043).
     *
     * @param {object|string} [$form|formId]
     * @param {boolean} [isOnResetMode=false] - the path of a `reset` event: `text` and `hidden` inputs
     *   then end on their `defaultValue`, as a native reset leaves them, and not on their value at bind
     *
     * @returns {object} the form's record
     *
     * @example
     * gina.validator.$forms['signup'].resetFields();
     * */
    var resetFields = function($form, isOnResetMode) {
        var _id = null;
        if ( typeof($form) == 'undefined' ) {
            if ( typeof(this.target) != 'undefined' ) {
                _id = this.target.getAttribute('id');
            } else {
                _id = this.getAttribute('id');
            }

            $form = instance.$forms[_id]
        } else if ( typeof($form) == 'string' ) {
            _id = $form;
            _id = _id.replace(/\#/, '');

            if ( typeof(instance.$forms[_id]) == 'undefined') {
                throw new Error('[ FormValidator::resetErrorsDisplay([formId]) ] `'+$form+'` not found')
            }

            $form = instance.$forms[_id]
        }

        // #B1043 — a submit waiting for a staged upload of this form (#B726) belongs to the values the reset
        // replaces: drop it, so the upload's settle replays nothing, and release the busy state its gesture
        // armed, unless a request of the form's own is in flight (its settle owns that state)
        if ( $form.stagedUploadWait ) {
            $form.stagedUploadWait = null;
            if ( !/^true$/i.test($form.isSending) ) {
                disarmSubmitLoading($form);
            }
        }

        if ($form.fieldsSet) {

            var elId            = null
                , $element      = null
                , tagName       = null
                , type          = null
                , value         = null // current value
                , defaultValue  = null
            ;
            var resetInfo = null;
            // #B1087 — the form-associated custom elements whose own `formResetCallback` runs after the loop
            var faceResets = [];
            $form.isBeingReseted = true;
            $form.resetCount = ( $form.resetCount || 0 ) + 1;
            // the flag must come down whatever happens here: left up, it would silence the form's live
            // check for good
            try {
                for (var f in $form.fieldsSet) {

                    $element    = document.getElementById(f);
                    // #B1036 — getElementById answers the first holder of the id in the page, here not
                    // one of this form's controls: look among the form's own
                    if ( $element && $element.form != $form.target && $form.target.elements ) {
                        $element = null;
                        for (var e = 0, eLen = $form.target.elements.length; e < eLen; ++e) {
                            if ( $form.target.elements[e].id === f ) {
                                $element = $form.target.elements[e];
                                break;
                            }
                        }
                    }
                    // a field removed from the page since the bind has nothing to restore
                    if ( !$element ) { continue; }
                    // #B1041 — a form-associated custom element (bound by `getOwnedFaces`: its tag name holds
                    // a `-`) restores itself: gina cancels the native reset, which would have run the element's
                    // own `formResetCallback`, so the reset calls it, after this loop (#B1087). An element
                    // without one keeps its value, as a native reset leaves it.
                    if ( $element.tagName.indexOf('-') > -1 ) {
                        // #B1087 — a component moved into another form since the bind is that form's to reset,
                        // as natively: the `form` property the bind gave it still names this form, so the
                        // #B1036 lookup above kept it; membership in this form's `elements` is the test
                        if ( $form.target.elements && Array.prototype.indexOf.call($form.target.elements, $element) < 0 ) {
                            continue;
                        }
                        if ( typeof($element.formResetCallback) == 'function' ) {
                            faceResets.push($element);
                        }
                        continue;
                    }
                    type        = $element.tagName.toLowerCase();
                    tagName     = $element.tagName;

                    if ( /textarea/i.test(tagName) ) {
                        defaultValue = $form.fieldsSet[f].defaultValue;
                        $element.value = defaultValue;
                        triggerEvent(gina, $element, 'change');
                        continue;
                    }

                    if (type == 'input') {

                        defaultValue = $form.fieldsSet[f].defaultValue;

                        if ( /^(checkbox|radio)$/i.test($element.type) ) {
                            $element.checked = $form.fieldsSet[f].defaultChecked;
                        } else if ( !/^(checkbox|radio)$/i.test($element.type) ) {
                            $element.value = defaultValue;
                        }
                        triggerEvent(gina, $element, 'change');

                    } else if ( type == 'select' ) {
                        defaultValue = $form.fieldsSet[f].selectedIndex || 0;
                        $element.selectedIndex = defaultValue;
                        // an empty select has no option to read
                        $element.dataset.value = ( $element.options[ $element.selectedIndex ] ) ? $element.options[ $element.selectedIndex ].value : '';
                        triggerEvent(gina, $element, 'change');
                    }

                }
                // #B1087 — the components restore themselves once every other control is restored, as a
                // native reset runs their callbacks after it has reset each control: a callback reading a
                // sibling sees the restored value. Still under `isBeingReseted`, before the pass reads the
                // form. A throwing callback is reported, as the browser reports one, and the others still run.
                for (var fr = 0, frLen = faceResets.length; fr < frLen; ++fr) {
                    try {
                        faceResets[fr].formResetCallback();
                    } catch (formResetErr) {
                        setTimeout(function onFormResetCallbackError() { throw formResetErr; }, 0);
                    }
                }
                // On reset mode the collector writes `text` and `hidden` values too: still under the flag
                resetInfo = ( isOnResetMode === true )
                    ? getFormValidationInfos($form.target, $form.rules, true)
                    : getFormValidationInfos($form.target, $form.rules);
            } finally {
                delete $form.isBeingReseted;
            }

            // The one pass of a reset: it stores and paints nothing (`isSilentPass`, read by validate's
            // `query` waiter), it only re-reads the gate. `ginaFormIsResetting` is one-shot, consumed by the
            // call that follows it.
            $form.target.dataset.ginaFormIsResetting = true;
            $form.errors = {};
            handleErrorsDisplay($form.target, {});
            var onSilentResetValidation = function(result) {
                var isFormValid = result.isValid();
                console.debug('silent reset validation result[isValid:'+isFormValid+']: ', result);
                // a request in flight holds the trigger, and its settle releases it: the `true` branch
                // would clear that lock
                if ( isFormValid && /^true$/i.test($form.isSending) ) {
                    return;
                }
                updateSubmitTriggerState( $form.target , isFormValid );
            };
            onSilentResetValidation.isSilentPass = true;
            // The rescue of a clean verdict on a `query` field not last (#B348): this pass writes neither
            // `isSubmitting` nor `isValidating` either, so no other branch of the waiter would call it back.
            onSilentResetValidation.isRevealCompletion = true;
            // Live check off: the trigger is never gated, so `resetFields()` has nothing to re-read, and the
            // pass would send its `query` and clear a native `disabled` the page set. A `reset` event keeps
            // its pass, as it always had.
            if ( isOnResetMode === true || !/^false$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) ) {
                validate($form.target, resetInfo.fields, resetInfo.$fields, $form.rules, onSilentResetValidation);
            }
        }

        return $form
    }

    var submit = function () {

        var $form = null, _id = null, $target = null;

        if ( typeof(this.getAttribute) != 'undefined' ) {
            _id = this.getAttribute('id');
            $target = this;
        } else if ( typeof(this.target) != 'undefined' && this.target != null && typeof(this.target.getAttribute) != 'undefined' ) {
            _id = this.target.getAttribute('id');
            $target = this.target
        }

        if ( typeof(instance.$forms[_id]) == 'undefined') {
            throw new Error('[ FormValidator::submit() ] not `$form` binded. Use `FormValidator::getFormById(id)` or `FormValidator::validateFormById(id)` first ')
        }

        triggerEvent(gina, $target, 'submit');

        return this;
    }



    /**
     * nestBracketNotationKey — expand a single bracket-notation field name into a
     * nested object/array tree, in place. Byte-faithful port of the data helper's
     * `parseLocalObj` (`helpers/data/src/main.js`) so the programmatic `send(FormData)`
     * path nests exactly like the declarative `formatDataFromString` path (#B92).
     *
     * Values are placed VERBATIM — no url-decode, no `"true"`/`"false"`/`"null"`
     * coercion — because the non-binary body is posted as `application/json` and the
     * server keeps JSON keys/values as sent (#B28). A next segment that is an index
     * (see the rule below) makes the current level an array. A level that mixes indexes and names is an object keyed
     * by both, whatever came first (#B596): a name reaching a level that already holds
     * an array copies the array into an object before the walk goes on.
     * A segment is an index while it is a whole number written without a leading zero and the
     * document has opened at most 1,000 empty list slots; past that it is a name, and its level is
     * an object: `a[9999999]=1` gives `{ a: { 9999999: '1' } }` (#B1276).
     * A segment names a key of the document's own: `toString[x]=1` gives `{ toString: { x: '1' } }`.
     * A level that is not an object or a list (a number, a boolean) takes no nested field (#B1288).
     * A path of more than 65 segments (64 brackets) is dropped, like a reserved one (#B1300).
     *
     * @inner
     * @param {(object|Array)} obj - accumulator, mutated in place and returned
     * @param {Array<string>} key - the split key path, e.g. `item[0][id]` -> `['item','0','id']`
     * @param {number} k - current recursion depth into `key`
     * @param {*} value - the field value to assign at the leaf
     * @param {object} [budget] - `{ n: <empty list slots left> }`, updated in place; start from an
     *   object accumulator and pass the same budget for every key of one document (#B1276). Left out,
     *   the call gets its own budget of 1,000.
     * @returns {(object|Array)} the accumulator (never a replacement — #B591 removed the rebind that pretended otherwise)
     *
     * @example
     * // 'item[0][id]' -> ['item','0','id']
     * nestBracketNotationKey({}, ['item','0','id'], 0, 'x'); // { item: [ { id: 'x' } ] }
     *
     * @example
     * // 'list[0][id]' then 'list[name]': one object, nothing lost
     * var o = nestBracketNotationKey({}, ['list','0','id'], 0, 'x');
     * nestBracketNotationKey(o, ['list','name'], 0, 'y'); // { list: { 0: { id: 'x' }, name: 'y' } }
     */
    var nestBracketNotationKey = function(obj, key, k, value, budget) {

        // #B1300 — a name nests 64 levels at most (65 segments); a deeper one is dropped whole,
        // like a reserved one. Inline, and the same text in both copies.
        if ( key.length > 65 ) {
            return obj;
        }

        // #B446 — client-side twin of the server guard in helpers/data. Field names come
        // from the form / FormData, so a segment named `__proto__`, `constructor` or
        // `prototype` would assign through to Object.prototype for the whole page. Drop
        // the path rather than throwing: these names are never legitimate field names, and
        // a throw here would break submission of the entire form.
        for (let _s = 0, _sLen = key.length; _s < _sLen; ++_s) {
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

        for (let i = 0, len = key.length; i < len; i++) {
            // by default
            let _key = key[k];
            if (i == k) {
                // Array or Object ?
                // #B792 — was: if ( typeof(obj[ key[k] ]) == 'undefined' || typeof(obj[ key[k] ]) == 'string' ) {
                // Byte-parity twin of the server helper `helpers/data parseLocalObj`: a slot an
                // earlier segment set to `null` cannot hold children, so descending into it threw.
                // Treat null like a string slot — replace with a fresh container and descend. Pinned
                // identical to the server by test/core/validator-send-formdata-nesting.test.js.
                // #B1288 — was: if ( obj[ key[k] ] === null || typeof(obj[ key[k] ]) == 'undefined' || typeof(obj[ key[k] ]) == 'string' ) {
                if ( !Object.prototype.hasOwnProperty.call(obj, key[k]) || obj[ key[k] ] === null || typeof(obj[ key[k] ]) == 'undefined' || typeof(obj[ key[k] ]) == 'string' ) {
                    if ( Array.isArray(obj) ) {
                        // index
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

                // Assigning value
                if (k == key.length-1) {
                    let _value = ( typeof(value) != 'undefined' ) ? value : '';
                    if ( Array.isArray( obj[key[k]] ) ) {
                        obj[key[k]].push(_value);
                    }
                    else {
                        obj[ key[k] ] = _value;
                    }
                    break;
                }
                // Assigning index or key
                else {
                    // #B591 — was:
                    //     if ( /^\d+$/.test(key[k]) && !Array.isArray(obj) ) {
                    //         obj = [];
                    //     }
                    // The rebind only rebound the LOCAL, the slot below was then seeded with
                    // null and the recursion dereferenced it: every path through it threw, so
                    // a field named `0[a]` broke the whole submission. Same removal as the
                    // server helper (helpers/data `parseLocalObj`); a numeric segment under an
                    // object now creates a plain object slot.
                    // Init array or object
                    if ( typeof(obj[ _key ]) == 'undefined' ) {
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

                    nestBracketNotationKey(obj[ _key ], key, k+1, value, budget);
                }
            }
        }

        return obj;
    }


    /**
     * armSubmitLoading
     *
     * Marks `$trigger` as running (`data-gina-loading="true"`, or whatever
     * `gina.config.loadingAttribute` names) and remembers it on the form instance so
     * every terminal path can release it — including the ones that never reach an
     * XHR and therefore have no `$submitTrigger` of their own in scope.
     *
     * The element is stashed rather than re-derived because the two are NOT always
     * the same: `send()` resolves `$submitTrigger` once from `$form.submitTrigger`
     * (an id) at its own entry, which a rejected submit never reaches, and which a
     * second click on a different button would have overwritten by then. The stash
     * is a single reference per form, replaced on each arm and nulled on disarm, so
     * it can not retain a detached node past the submit that created it.
     *
     * @param {object} $formInstance - the form instance (`instance.$forms[id]`)
     * @param {object} $trigger - the element the user operated
     *
     * @returns {boolean} true when the trigger was marked
     *
     * FIRST ARM WINS until the state is released. A form runs one submit at a time — that
     * is what `withRateLimit` enforces — so a second attempt arriving mid-flight is about
     * to be refused, and must not take ownership: on a form with several submit buttons it
     * would move the stash to the refused trigger, leaving the trigger that actually owns
     * the request armed with nothing left to release it.
     *
     * @example
     * armSubmitLoading(instance.$forms[$form.id], loadingState.resolveTrigger($el, $target));
     *
     * @inner
     */
    var armSubmitLoading = function($formInstance, $trigger) {
        if ( !$formInstance || !$trigger ) {
            return false;
        }
        if ($formInstance.loadingTrigger) {
            return false;
        }
        $formInstance.loadingTrigger = $trigger;
        return loadingState.arm($trigger);
    };

    /**
     * disarmSubmitLoading
     *
     * Releases whatever `armSubmitLoading` marked for this form
     * (`data-gina-loading="false"`) and drops the stash. Idempotent and safe to call
     * on a form that was never armed — every terminal path calls it unconditionally
     * rather than trying to work out whether arming happened.
     *
     * #B247: the validation-rejected path is the one that stranded consumer loading
     * state, because a rejected submit sends nothing and so never reaches any XHR
     * settle. `send()`'s rate-limit early return is the same shape and is covered
     * too; `loadend` covers success, error, timeout and abort alike.
     *
     * @param {object} $formInstance - the form instance (`instance.$forms[id]`)
     *
     * @returns {boolean} true when a marked trigger was released
     *
     * @example
     * disarmSubmitLoading(instance.$forms[_id]); // on reject, settle, timeout or abort
     *
     * @inner
     */
    var disarmSubmitLoading = function($formInstance) {
        if ( !$formInstance || !$formInstance.loadingTrigger ) {
            return false;
        }
        var released = loadingState.disarm($formInstance.loadingTrigger);
        $formInstance.loadingTrigger = null;
        return released;
    };

    /**
     * holdTriggerFocus — remember the submit trigger gina is about to blur.
     *
     * A natively `disabled` control cannot hold focus: the instant gina disables an
     * in-flight submit trigger the browser moves focus to `<body>`, and re-enabling
     * does not bring it back (both measured). Every keyboard submit therefore loses
     * the user's place. Only the native-`disabled` branch is recorded — an `<a>`
     * receives `aria-disabled`, which does not blur (measured), so it needs no restore.
     *
     * @param   {object} $form    - the form instance, which carries the stash.
     * @param   {object} $trigger - resolved submit trigger; may be null.
     * @returns {boolean} true when focus was captured for a later restore.
     *
     * @example
     * holdTriggerFocus($myFormInstance, $mySaveButton);
     *
     * @inner
     */
    var holdTriggerFocus = function($form, $trigger) {
        if ( !$form || !$trigger ) {
            return false;
        }
        if ( typeof(document) === 'undefined' || !document ) {
            return false;
        }
        if ( document.activeElement !== $trigger ) {
            return false;
        }
        $form.ginaA11yFocusReturn = $trigger;
        return true;
    };

    /**
     * releaseTriggerFocus — put focus back on the trigger gina blurred.
     *
     * Deliberately conservative: it restores ONLY when focus is still exactly where
     * the disable dropped it (`<body>`) and the trigger is still in the document. If
     * anything else claimed focus while the request was in flight — a popin opened, a
     * redirect ran, the failed-submit branch moved focus to the first invalid field —
     * that decision wins and gina undoes nothing. gina restores what gina took, never
     * more.
     *
     * @param   {object} $form - the form instance holding the stash.
     * @returns {boolean} true when focus was actually restored.
     *
     * @example
     * releaseTriggerFocus($myFormInstance);
     *
     * @inner
     */
    var releaseTriggerFocus = function($form) {
        if ( !$form || !$form.ginaA11yFocusReturn ) {
            return false;
        }
        var $trigger = $form.ginaA11yFocusReturn;
        $form.ginaA11yFocusReturn = null;
        if ( typeof(document) === 'undefined' || !document ) {
            return false;
        }
        // Nothing else may have claimed focus in the meantime.
        if ( document.activeElement && document.activeElement !== document.body ) {
            return false;
        }
        var _stillThere = ( typeof($trigger.isConnected) == 'boolean' )
            ? $trigger.isConnected
            : ( document.body && document.body.contains($trigger) );
        if ( !_stillThere || typeof($trigger.focus) != 'function' ) {
            return false;
        }
        $trigger.focus();
        return true;
    };

    /**
     * armSubmitA11y — expose an in-flight submit to assistive technology.
     *
     * Three things at once, all scoped to the request window: capture the trigger's
     * focus before the caller's native disable blurs it, mark the trigger busy, and
     * announce the start once through the form's polite region.
     *
     * Two placement decisions worth keeping:
     * - `aria-busy` goes on the TRIGGER, never the form. The live region lives inside
     *   the form, and an ancestor marked busy MAY be treated as "defer announcements in
     *   this subtree", which would silence the very region used to announce. ARIA 1.2
     *   defines no normative behaviour here, so this is a cheap hedge, not a spec
     *   requirement — and it is explicitly NOT a claim about what implementations do:
     *   measured 2026-08-05 on VoiceOver/Chrome, an announcement from inside an
     *   `aria-busy="true"` ancestor WAS spoken, so at least that pairing does not defer.
     *   The placement costs nothing and still guards ATs that might; do not restate it
     *   as "assistive tech commonly defers" — that wording was wrong and was corrected.
     * - This window is only ever reached once a request is genuinely in flight, so a
     *   validation-rejected submit never arms and never announces. That is what keeps
     *   the arm-before-validate loading state from producing a busy/not-busy flap.
     *
     * @param   {object} $form    - the form instance.
     * @param   {object} $trigger - resolved submit trigger; may be null.
     * @returns {boolean} true when this call produced the announcement.
     *
     * @example
     * armSubmitA11y($myFormInstance, $mySaveButton);
     *
     * @inner
     */
    var armSubmitA11y = function($form, $trigger) {
        if ( !$form ) {
            return false;
        }
        if ($trigger) {
            if ( !/^A$/i.test($trigger.tagName) ) {
                holdTriggerFocus($form, $trigger);
            }
            $trigger.setAttribute('aria-busy', 'true');
        }
        // readyState 1 and 3 both reach here; announce once per request.
        if ( $form.ginaA11yBusy ) {
            return false;
        }
        $form.ginaA11yBusy = true;
        if ( $form.target ) {
            announceA11yStatus($form.target, a11yLabel('submitting'));
        }
        return true;
    };

    /**
     * releaseSubmitA11y — clear the in-flight submit exposure.
     *
     * Idempotent, because both the readyState-4 release and the `loadend` fail-safe
     * run it. Deliberately announces nothing on completion: an errored response is
     * already announced field-by-field by `handleErrorsDisplay`, and writing a second
     * status over a polite region in the same beat can cut that announcement off.
     *
     * @param   {object} $form    - the form instance.
     * @param   {object} $trigger - resolved submit trigger; may be null.
     * @returns {boolean} true when focus was restored to the trigger.
     *
     * @example
     * releaseSubmitA11y($myFormInstance, $mySaveButton);
     *
     * @inner
     */
    var releaseSubmitA11y = function($form, $trigger) {
        if ( !$form ) {
            return false;
        }
        if ($trigger) {
            $trigger.removeAttribute('aria-busy');
        }
        $form.ginaA11yBusy = false;
        return releaseTriggerFocus($form);
    };

    /**
     * send
     * N.B.: no validation here; if you want to validate against rules, use `.submit()` or `.validateFormById(formId)` before
     *
     * Reads nothing from the event being dispatched when it runs (#B758): with no `data` it
     * sends an empty body, and a staged upload's group comes from the file input its virtual
     * upload form stages for (`data-gina-form-upload-group`, `untagged` when unset).
     *
     * An answer sent as an attachment (`attachment`, in any letter case, with or without
     * parameters, #B289) is saved as a file whatever its type, and `success.<id>` receives the
     * file's summary, `{ status, statusText, responseType, type, size }`: its body is never read
     * as JSON or HTML (#B1186).
     *
     * @param {object|FormData} [data] - the payload: a plain object (sent as JSON) or a FormData object (https://developer.mozilla.org/en-US/docs/Web/API/FormData/Using_FormData_Objects); omitted, an empty body is sent
     * @param {object} [ options ] : { isSynchrone: false, withCredentials: true, withRateLimit: true }
     * @returns {void}
     *
     * @example
     * // after your own validation, post the form's data over AJAX
     * gina.validator.$forms['signup'].send(result.toData());
     * */
    var send = function(data, options) {


        var $target = this.target , id = $target.getAttribute('id');
        var $form   = instance.$forms[id] || this;
        var $submitTrigger = document.getElementById($form.submitTrigger) || null;
        var result  = null;
        var XHRData = null;
        var isAttachment = null; // handle download
        var hFormIsRequired = null;
        // #gh76 — per-send capture of the popin the SUBMITTING form lives in (or null),
        // read at the settle below. `$form.eventData` is per form and a second send would
        // overwrite it; this closure is per send (#B175 made the XHR per send).
        /** @type {{ popin: (object|null), target: (HTMLElement|null), swap: string, select: (string|null), targetAttr: (string|null), rebindSelf: boolean, overrides: (object|undefined), sync: (string|undefined), syncDerived: (boolean|undefined), syncKey: (HTMLElement|undefined), superseded: (boolean|undefined), disabledElts: (Array<HTMLElement>|null|undefined) }} */
        var sendCtx = { popin: null, target: null, swap: 'innerHTML', select: null, targetAttr: null, rebindSelf: false };
        // #gh76 slice 4 — the receiver and the caller's ORIGINAL options, captured BEFORE the
        // merge below stamps headers into them: a `data-gina-form-sync="queue"` submit is
        // replayed by re-entering send() from the settle chokepoint, and it must re-enter with
        // what the caller passed, never with this send's merged copy.
        var syncReceiver = this, syncRawOptions = options, syncEntry = null, syncParsed = null;

        options = (typeof (options) != 'undefined') ? merge(options, xhrOptions) : xhrOptions;

        // forward callback to HTML data event attribute through `hform` status
        // success -> data-gina-form-event-on-submit-success
        // error -> data-gina-form-event-on-submit-error
        // afterswap -> data-gina-form-event-on-swap (#gh76 slice 2)
        // #gh76 slice 4 — read here, above the gate, so the coordination decision below can
        // refuse a submit into the declared error channel. The binding itself still happens
        // at its own site further down.
        hFormIsRequired = ( $target.getAttribute('data-gina-form-event-on-submit-success') || $target.getAttribute('data-gina-form-event-on-submit-error') || $target.getAttribute('data-gina-form-event-on-swap') ) ? true : false;

        // #gh76 slice 4 — `data-gina-form-sync` declares what this submit does when another
        // request already owns the same key. Read before the gate below, because a form that
        // declares it OWNS its own overlap decision: the gate is `setOptions`-wide with no
        // per-form form, so `replace` and `queue` could not be reached otherwise.
        var syncAttr = $target.getAttribute('data-gina-form-sync');

        // Rate Limit to one request at the time
        // Attention: this should be an option
        // the request needs to be completed before another can be made
        // TODO - Check same url
        // #gh76 slice 4 — yields to `data-gina-form-sync` when that attribute is declared.
        // Absent ⇒ byte-identical behaviour to before.
        if (
            syncAttr === null
            && (
            /^true$/i.test(options.withRateLimit)
            && typeof($form.isSending) != 'undefined'
            && /^true$/i.test($form.isSending)
            ||
            /^true$/i.test(options.withRateLimit)
            && typeof($form.sent) != 'undefined'
            && /^true$/i.test($form.sent)
            )
        ) {
            // #B247 — deliberately NO loading-state release here. This return means a
            // request for this form is already in flight, so the trigger that owns it is
            // still legitimately loading and its own settle will release it. Releasing
            // here would clear the state mid-request; and because `armSubmitLoading` is
            // first-wins, the refused attempt never armed anything of its own to clear.
            return;
        }

        // #gh76 slice 4 — the coordination decision. It runs BEFORE `isSending` is claimed
        // below because `replace` aborts the in-flight request, and an XHR abort settles its
        // handler SYNCHRONOUSLY: claiming first would let that settle clear the very flag this
        // send had just taken (the #B332 class). The same ordering is why `ownedByEarlierSend`
        // is read after this block — after an abort, nothing is owned by an earlier send.
        // The strategy is the form's own `data-gina-form-sync` when it declares one, and is
        // otherwise DERIVED from the swap strategy it already declared — so the case this
        // slice exists for, two forms replacing one region, is coordinated with nothing
        // written in the markup. The attribute is the override, not the switch.
        if ( syncAttr !== null ) {
            syncParsed = parseSync(syncAttr);
        } else {
            syncParsed = deriveSync($target);
        }
        // An UNREADABLE value coordinates nothing, so there is nothing to decide here — and the
        // refusal it owes cannot be delivered from this far up, where the declared callbacks are
        // not bound yet. It is carried to the pre-flight below, beside its `-target`/`-swap`
        // siblings, and the gate above has already yielded because the attribute is present, so
        // the submit is guaranteed to reach it.
        if ( syncParsed && !syncParsed.error ) {
            var syncKey      = syncParsed.key || resolveSyncKey($target);
            var syncDecision = decideSync(syncParsed, syncRegistry.get(syncKey));
            if ( syncDecision.action === 'drop' ) {
                // #B247's ownership rule, re-derived for a TARGET key: a submit that stops here
                // never reaches an XHR, so no settle will release the loading state its own click
                // armed. The module-wide gate could return without releasing because it only ever
                // fires on the form that already owns the request — its settle does the release.
                // A target key coordinates DIFFERENT forms, so the one turned away here is usually
                // not the one running, and nothing else would ever release it. It releases only
                // what it owns: when this form IS the one in flight, the state belongs to that
                // request and its settle still owns it.
                if ( !( /^true$/i.test(instance.$forms[id].isSending) || /^true$/i.test($form.isSending) ) ) {
                    disarmSubmitLoading($form);
                }
                syncNotice(id, 'submit dropped (`drop`) — a request already owns this target');
                return;
            }
            if ( syncDecision.action === 'queue' ) {
                syncEntry = syncRegistry.get(syncKey);
                // a QUEUED submit keeps its loading state: it is genuinely pending, and the
                // replay re-enters send() with `armSubmitLoading` first-arm-wins, so the state
                // carries straight through to the real request's settle. Only a submit turned
                // AWAY releases.
                queueSyncSend(syncEntry, function replaySyncSend() { send.call(syncReceiver, data, syncRawOptions); });
                syncNotice(id, 'submit queued (`queue`) — a request already owns this target');
                return;
            }
            if ( syncDecision.abortPrevious ) {
                syncEntry = syncRegistry.get(syncKey);
                if ( syncEntry && syncEntry.xhr ) {
                    if ( syncEntry.ctx ) {
                        syncEntry.ctx.superseded = true;
                    }
                    try { syncEntry.xhr.abort(); } catch (abortErr) {}
                    syncNotice(id, ( syncParsed.derived )
                        ? 'the request that owned this target was superseded — a `'+ syncParsed.swap +'` answer replaces the region, so the one still on the wire is moot (declare `data-gina-form-sync` to choose otherwise)'
                        : 'the request that owned this target was superseded (`replace`)');
                    // That settle released the loading state on its way out (`loadend` covers
                    // abort). This send is the one now running, so it takes the state over:
                    // `armSubmitLoading` is first-arm-wins and the stash was just cleared, so
                    // on a same-form replace this is the arm that sticks; on two different
                    // forms the replacing one is already armed and this is a no-op.
                    armSubmitLoading(instance.$forms[id], $submitTrigger);
                }
            }
            sendCtx.sync        = syncParsed.strategy;
            sendCtx.syncDerived = !!syncParsed.derived;
            sendCtx.syncKey     = syncKey;
        }

        // #gh76 slice 2 — whether a PREVIOUS request still owns `isSending` and the armed
        // loading state, read BEFORE this attempt claims them. Only reachable with
        // `withRateLimit: false` (the gate above returns otherwise), and only consulted by
        // a pre-send refusal below — which must not clear state it does not own.
        var ownedByEarlierSend = /^true$/i.test(instance.$forms[id].isSending)
            || /^true$/i.test($form.isSending);

        instance.$forms[id].isSending = true;


        // `x-gina-form`definition
        //options.headers['X-Gina-Form-Location'] = gina.config.bundle;
        if ( typeof($form.id) != 'undefined' ) {
            options.headers['X-Gina-Form-Id'] = $form.id;
            if (
                typeof(gina.forms.rules) != 'undefined'
                && $form.rules.count() > 0
                && typeof($form.rules[$form.id]) != 'undefined'
            ) {
                options.headers['X-Gina-Form-Rule'] = $form.id +'@'+ gina.config.bundle;
            }
        }
        // if ( typeof($form.name) != 'undefined' ) {
        //     options.headers['X-Gina-Form-Name'] = $form.name;
        // }
        if ( typeof($form.target.dataset.ginaFormRule) != 'undefined' ) {
            options.headers['X-Gina-Form-Rule'] = $form.target.dataset.ginaFormRule +'@'+ gina.config.bundle;
        }

        // #gh76 — the popin context a request carries is the popin the SUBMITTING form is
        // rendered in, resolved by containment, never "some popin is open" (the former
        // isPopinContext() gate): a page form submitted while a non-modal popin was open
        // told the server it came from that popin — `self.isPopinContext()` read true and
        // the redirect came back as a popin redirect — the request-side half of the same
        // defect. Gated on the popin handler existing, as the settle site always was.
        sendCtx.popin = (
            typeof(gina.popin) != 'undefined'
            && gina.popin
            && typeof(gina.popin.getPopinContaining) == 'function'
        ) ? gina.popin.getPopinContaining($target) : null;
        if ( sendCtx.popin && sendCtx.popin.isOpen ) {
            if ( typeof(sendCtx.popin.id) != 'undefined' )
                options.headers['X-Gina-Popin-Id'] = sendCtx.popin.id;

            if ( typeof(sendCtx.popin.name) != 'undefined' )
                options.headers['X-Gina-Popin-Name'] = sendCtx.popin.name;
        }


        // #gh76 slice 4 — `hFormIsRequired` itself is now decided at the top of send(): the
        // coordination decision up there can refuse a submit, and a refusal must reach the
        // declared error channel. Only the listener binding stays here, where it always was.
        if (hFormIsRequired)
            listenToXhrEvents($form);

        // #gh76 slice 2 — a DECLARED swap target is resolved NOW, from the submitting form,
        // and carried to the settle in this closure (the htmx contract: the target is a
        // property of the issuing element, resolved before the request is sent). A target
        // or strategy that cannot be honoured refuses the submit before anything leaves —
        // fail-LOUD, deliberately the opposite of `data-gina-dialog-target`'s silent
        // full-replace fallback.
        var targetAttr = $target.getAttribute('data-gina-form-target');
        var swapAttr   = $target.getAttribute('data-gina-form-swap');
        var selectAttr = $target.getAttribute('data-gina-form-select');
        if ( targetAttr !== null ) {
            var resolvedTarget = resolveSwapTarget($target, targetAttr);
            if ( resolvedTarget.error ) {
                refuseSend($form, $target, id, hFormIsRequired, 'data-gina-form-target', targetAttr, resolvedTarget.error, ownedByEarlierSend);
                return;
            }
            sendCtx.target     = resolvedTarget.target;
            sendCtx.targetAttr = targetAttr;
        }
        if ( swapAttr !== null ) {
            var strategy = swapAttr.trim();
            if ( SWAP_STRATEGIES.indexOf(strategy) < 0 ) {
                refuseSend($form, $target, id, hFormIsRequired, 'data-gina-form-swap', swapAttr, 'unknown swap strategy `'+ strategy +'` (one of '+ SWAP_STRATEGIES.join(', ') +')', ownedByEarlierSend);
                return;
            }
            sendCtx.swap = strategy;
        }
        if ( selectAttr !== null && selectAttr.trim() !== '' ) {
            sendCtx.select = selectAttr.trim();
        }

        // #R8 — staged-upload send? (virtual `gina-upload-*` form) The upload-progress
        // channel below only activates for these sends.
        var isUploadXhr = /^gina\-upload/i.test(id);
        // uploadProgress -> data-gina-form-event-on-upload-progress (copied from the
        // file input's `data-gina-form-upload-on-progress` by the upload change
        // handler); no default: absent attribute = no `.hform` progress channel
        var uploadProgressHFormIsRequired = ( $target.getAttribute('data-gina-form-event-on-upload-progress') ) ? true : false;

        // #gh76 slice 4 — `data-gina-form-disabled-elt`: elements held disabled for the life
        // of this request, so a user cannot act on what the answer is about to change. Placed
        // AFTER every pre-send refusal and after the coordination decision, and BEFORE the XHR
        // is opened, so a refused submit can never strand a disabled control; released at the
        // `loadend` fail-safe below — the one chokepoint that covers error, abort and timeout
        // as well as success.
        // #gh76 slice 4 — the refusal deferred from the coordination decision above: delivered
        // HERE, where `listenToXhrEvents` has bound the declared error callback, and outside the
        // `-target`/`-swap` window so that window's shape is untouched.
        if ( syncParsed && syncParsed.error ) {
            refuseSend($form, $target, id, hFormIsRequired, 'data-gina-form-sync', syncAttr, syncParsed.error, ownedByEarlierSend);
            return;
        }

        var disabledAttr = $target.getAttribute('data-gina-form-disabled-elt');
        if ( disabledAttr !== null ) {
            var resolvedDisabled = resolveDisabledElts($target, disabledAttr);
            if ( resolvedDisabled.error ) {
                refuseSend($form, $target, id, hFormIsRequired, 'data-gina-form-disabled-elt', disabledAttr, resolvedDisabled.error, ownedByEarlierSend);
                return;
            }
            sendCtx.disabledElts = [];
            for (var dIdx = 0; dIdx < resolvedDisabled.elements.length; ++dIdx) {
                if ( disableForRequest(resolvedDisabled.elements[dIdx], id) ) {
                    sendCtx.disabledElts.push(resolvedDisabled.elements[dIdx]);
                }
            }
        }

        var url         = $target.getAttribute('action') || options.url;
        var method      = $target.getAttribute('method') || options.method;
        method          = method.toUpperCase();
        options.method  = method;
        options.url     = url;

        // #B175: one XHR per send. The module-scope XHR (created once at
        // validator init) was reused for every submit, and re-open()ing a
        // completed XHR synchronously replays the PREVIOUS submit's
        // still-assigned `onreadystatechange` handler (readyState 4 → 1):
        // that stale closure re-disabled the PREVIOUS form's submit trigger
        // and re-stamped its `data-gina-form-loading`, with no release path
        // (its readyState-4 release never comes — the handler is replaced
        // right below). A fresh LOCAL XHR per send makes handler, state and
        // lifecycle per-submit; nested handlers close over this local, never
        // the module var (the file-removal path already does exactly this
        // with `let xhr = setupXhr(...)`).
        // was:
        // if (!xhr) {
        //     xhr = setupXhr(options);
        // }
        var xhr = setupXhr();

        // to upload, use `multipart/form-data` for `enctype`
        var enctype = $target.getAttribute('enctype') || options.headers['Content-Type'];


        if ( options.withCredentials ) {

            if ('withCredentials' in xhr) {
                // XHR for Chrome/Firefox/Opera/Safari.
                if (options.isSynchrone) {
                    xhr.open(options.method, options.url, options.isSynchrone)
                } else {
                    xhr.open(options.method, options.url)
                }
            } else if ( typeof XDomainRequest != 'undefined' ) {
                // XDomainRequest for IE.
                xhr = new XDomainRequest();
                xhr.open(options.method, options.url);
            } else {
                // CORS not supported.
                xhr = null;
                result = 'CORS not supported: the server is missing the header `"Access-Control-Allow-Credentials": true` ';
                triggerEvent(gina, $target, 'error.' + id, result);

                return
            }

            if ( typeof(options.responseType) != 'undefined' ) {
                xhr.responseType = options.responseType;
            } else {
                xhr.responseType = '';
            }

            xhr.withCredentials = true;
        } else {
            if (options.isSynchrone) {
                xhr.open(options.method, options.url, options.isSynchrone)
            } else {
                xhr.open(options.method, options.url)
            }
        }

        // setting up headers -    all but Content-Type ; it will be set right before .send() is called
        for (var hearder in options.headers) {
             //if ( hearder == 'Content-Type' && typeof (enctype) != 'undefined' && enctype != null && enctype != '') {
             //    options.headers[hearder] = enctype
             //}
            if (hearder == 'Content-Type' && typeof (enctype) != 'undefined' && enctype != null && enctype != '')
                continue;

            xhr.setRequestHeader(hearder, options.headers[hearder]);
        }

        // #CSRF2 follow-up — inject X-Gina-CSRF-Token on mutating methods
        if ( isMutatingMethod(options.method) ) {
            var csrfToken = readCsrfCookie();
            if (csrfToken) {
                xhr.setRequestHeader('X-Gina-CSRF-Token', csrfToken);
            }
        }

        if (xhr) {
            // #B175 fail-safe release: `loadend` fires on success, error,
            // timeout and abort alike — the lock armed below (submit trigger
            // disabled + `data-gina-form-loading`) must never outlive its
            // request. Idempotent with the readyState-4 release; one listener
            // per XHR (fresh per send), so nothing accumulates.
            if ( typeof(xhr.addEventListener) == 'function' ) {
                xhr.addEventListener('loadend', function onSendSettled() {
                    $form.isSending = false;
                    $form.sent = false;
                    if ($submitTrigger) {
                        // For A tag: aria-disabled=true
                        if ( /^A$/i.test($submitTrigger.tagName) ) {
                            // #B312 — unconditional again: the live-check gate now marks
                            // `data-gina-form-submit-gated` (its own channel, untouched
                            // here), so the in-flight lock is aria-disabled's only
                            // framework writer on this trigger and the #B309 verdict
                            // replay — a conditional re-mark read from the form's
                            // `_gateMarked` shadow (commit cf366c34a) — had nothing left
                            // to replay and is retired. An authored aria mark set
                            // mid-flight is still released here; that was equally true
                            // of the replay.
                            $submitTrigger.removeAttribute('aria-disabled');
                        } else {
                            $submitTrigger.removeAttribute('disabled');
                        }
                    }
                    $form.target.removeAttribute('data-gina-form-loading');
                    // #B247 — the trigger-scoped release rides the same fail-safe:
                    // `loadend` is the one hook that covers abort and error too.
                    disarmSubmitLoading($form);
                    // #A11Y4 — last, so focus lands on a trigger that is fully settled:
                    // re-enabled above and no longer flagged loading.
                    releaseSubmitA11y($form, $submitTrigger);
                    // #gh76 slice 4 — the same one chokepoint releases what this request held
                    // disabled, frees its coordination slot and starts the next deferred
                    // submit. A slot is freed only by the request that owns it (a late settle
                    // must never evict a newer one — the XHR object is that identity), and a
                    // SUPERSEDED settle does not shift: the request that replaced it claims
                    // the slot on the very next statement of the aborting send().
                    releaseDisabledElts(sendCtx.disabledElts);
                    sendCtx.disabledElts = null;
                    if ( sendCtx.syncKey ) {
                        var settledEntry = syncRegistry.get(sendCtx.syncKey);
                        if ( settledEntry && settledEntry.xhr === xhr ) {
                            settledEntry.xhr = null;
                            settledEntry.ctx = null;
                            if ( !sendCtx.superseded ) {
                                shiftSyncQueue(settledEntry);
                            }
                        }
                    }
                });
            }
            // #gh76 slice 4 — claiming the coordination slot is deliberately deferred to the
            // line AFTER `xhr.send()` at each of its three sites: claiming here would leave a
            // key wedged "busy" forever on the one path that opens an XHR and never sends it
            // (a `processFiles` failure on the binary branch), because `loadend` — the only
            // release — never fires for a request that never left.
            var claimSyncSlot = function() {
                if ( !sendCtx.syncKey ) {
                    return;
                }
                var claimed = syncRegistry.get(sendCtx.syncKey);
                if ( !claimed ) {
                    claimed = { xhr: null, ctx: null, queue: [] };
                    syncRegistry.set(sendCtx.syncKey, claimed);
                }
                claimed.xhr = xhr;
                claimed.ctx = sendCtx;
            };
            // catching ready state cb
            // Data loading ...
            if ( /^(1|3)$/.test(xhr.readyState) ) {
                $form.target.setAttribute('data-gina-form-loading', true);
                // #A11Y4 — must run BEFORE the native disable below, which blurs the trigger.
                armSubmitA11y($form, $submitTrigger);
                if ($submitTrigger) {
                    // For A tag: aria-disabled=true
                    if ( /^A$/i.test($submitTrigger.tagName) ) {
                        $submitTrigger.setAttribute('aria-disabled', true);
                    } else {
                        $submitTrigger.setAttribute('disabled', true);
                    }
                }
            }
            //handleXhrResponse(xhr, $target, id, $form, hFormIsRequired);
            xhr.onreadystatechange = function onValidationCallback(event) {
                // #gh76 slice 4 — a request superseded by `data-gina-form-sync="replace"`
                // settles SYNCHRONOUSLY inside the aborting send()'s own decision, before that
                // send has claimed this latch: clearing it unconditionally here would clear the
                // NEW cycle's flag and strand it (the #B332 class).
                if ( !sendCtx.superseded ) {
                    $form.isSubmitting = false;
                }
                // #B175: `isSending` is no longer cleared here — this handler
                // first fires at readyState 1 (synchronously at open()), so an
                // early clear made the flag false for almost the whole request
                // while its name promises "a request is in flight". It now
                // spans send() → settled: cleared in the readyState-4 release
                // below and in the `loadend` fail-safe above.
                // was: $form.isSending = false;

                // limit send trigger to 1 sec to prevent from double clicks
                // setTimeout( function onSent() {
                //     $form.sent = false;
                // }, 1000); // 1000

                // Data loading ...
                if ( /^(1|3)$/.test(xhr.readyState) ) {
                    $form.target.setAttribute('data-gina-form-loading', true);
                    // #A11Y4 — must run BEFORE the native disable below, which blurs the trigger.
                    armSubmitA11y($form, $submitTrigger);
                    if ($submitTrigger) {
                        // For A tag: aria-disabled=true
                        if ( /^A$/i.test($submitTrigger.tagName) ) {
                            $submitTrigger.setAttribute('aria-disabled', true);
                        } else {
                            $submitTrigger.setAttribute('disabled', true);
                        }
                    }
                }
                // In case the user is also redirecting
                var redirectDelay = (/Google Inc/i.test(navigator.vendor)) ? 50 : 0;

                // responseType interception
                if (xhr.readyState == 2) {
                    // #B289 — the shared test (isAttachmentDisposition, utils/events.js): a bare `attachment`,
                    // `attachment ;` or another letter case is a file too, and is saved instead of handled as
                    // the page's answer
                    // was: isAttachment    = ( /^attachment\;/.test( xhr.getResponseHeader("Content-Disposition") ) ) ? true : false;
                    isAttachment    = isAttachmentDisposition( xhr.getResponseHeader("Content-Disposition") );
                    // force blob response type
                    if ( !xhr.responseType && isAttachment ) {
                        xhr.responseType = 'blob';
                    }
                }

                if (xhr.readyState == 4) {

                    $form.sent = false;
                    $form.isSending = false; // #B175 — see the note at the handler top
                    if ($submitTrigger) {
                        // For A tag: aria-disabled=true
                        if ( /^A$/i.test($submitTrigger.tagName) ) {
                            // #B312 — unconditional again, in step with the loadend
                            // release above (the #B309 verdict replay is retired with
                            // the shared attribute — the gate marks its own channel
                            // now), and the stray 2nd argument fixed by #B309 stays
                            // gone.
                            // was:
                            // $submitTrigger.removeAttribute('aria-disabled', true);
                            $submitTrigger.removeAttribute('aria-disabled');
                        } else {
                            // was: $submitTrigger.removeAttribute('disabled', true);
                            $submitTrigger.removeAttribute('disabled');
                        }
                    }
                    $form.target.removeAttribute('data-gina-form-loading');
                    // #B247 — idempotent with the `loadend` release above
                    disarmSubmitLoading($form);
                    // #A11Y4 — last, so focus lands on a fully settled trigger; idempotent
                    // with the `loadend` release, which may already have restored it.
                    releaseSubmitA11y($form, $submitTrigger);

                    // #gh76 slice 4 — this request was superseded by a later submit on the same
                    // `data-gina-form-sync` key. Its RELEASE arms above have run, and must: the
                    // trigger, the loading state and the a11y state may never outlive their
                    // request. Its DISPATCH arms must not run at all — an aborted XHR settles at
                    // readyState 4 with status 0, which the transport arm below reads as a 408
                    // the server never sent (#B447). A deliberate abort is not an error: it
                    // reaches its own `abort.<id>` channel and stops there, so neither `error`
                    // nor `data-gina-form-event-on-submit-error` ever sees it.
                    if ( sendCtx.superseded ) {
                        triggerEvent(gina, $target, 'abort.' + id, {
                            status  : 0,
                            reason  : 'superseded',
                            sync    : sendCtx.sync || null,
                            // the default needs no attribute, so a page seeing this event may
                            // find nothing in its own markup that asked for it: say which it was
                            derived : !!sendCtx.syncDerived
                        });
                        return;
                    }

                    var $popin          = null;
                    var blob            = null;
                    var contentType     = xhr.getResponseHeader("Content-Type");

                    // 200, 201, 201' etc ...
                    if( /^2/.test(xhr.status) ) {

                        try {

                            // handling blob xhr download
                            if ( /blob/.test(xhr.responseType) || isAttachment ) {
                                if ( typeof(contentType) == 'undefined' || contentType == null) {
                                    contentType = 'application/octet-stream';
                                }

                                blob = new Blob([this.response], { type: contentType });

                                //Create a link element, hide it, direct it towards the blob, and then 'click' it programatically
                                var a = document.createElement('a');
                                a.style = "display: none";
                                document.body.appendChild(a);
                                //Create a DOMString representing the blob and point the link element towards it
                                var url = window.URL.createObjectURL(blob);
                                a.href = url;
                                var contentDisposition = xhr.getResponseHeader("Content-Disposition");
                                a.download = getFilenameFromContentDisposition(contentDisposition);
                                //programatically click the link to trigger the download
                                a.click();

                                //release the reference to the file by revoking the Object URL
                                window.URL.revokeObjectURL(url);

                                // If you get `Failed to load resource: Frame load interrupted`,
                                // add to your download link the attribute `data-gina-link`
                                // This will convert the regular HTTP Request to an XML Request

                                result = {
                                    status : xhr.status,
                                    statusText: xhr.statusText,
                                    responseType: blob.type,
                                    type : blob.type,
                                    size : blob.size
                                }

                            }
                            // normal case
                            else {
                                result = xhr.responseText;
                            }



                            // #B1186 — an attachment saved as a file above has no text body: on a blob
                            // request reading `xhr.responseText` throws, and the throw became a false 422
                            // `error` after the file was saved. Like handleXhr (utils/events.js, its
                            // `!result` guard), the JSON and HTML branches read the body only when no
                            // file was saved, so the attachment reaches `success` with its summary.
                            // was: if ( /\/json/.test( contentType ) ) {
                            if ( !blob && /\/json/.test( contentType ) ) {
                                result = JSON.parse(xhr.responseText);

                                if ( typeof(result.status) == 'undefined' ) {
                                    result.status = xhr.status;
                                }
                                // Fixed on 2025-03-13 Allowing toolbar to ubdate after xhr results
                                // TODO - Allowing to revert to previously loaded data via a close button
                                if (gina && envIsDev && typeof(window.ginaToolbar) && typeof(result) != 'undefined') {
                                    window.ginaToolbar.update('data-xhr', result);
                                }
                            }

                            // #B1186 — see the JSON branch: only an answer not saved as a file
                            // was: if ( /\/html/.test( contentType ) ) {
                            if ( !blob && /\/html/.test( contentType ) ) {

                                result = {
                                    contentType : contentType,
                                    content     : xhr.responseText
                                };

                                if ( typeof(result.status) == 'undefined' )
                                    result.status = xhr.status;

                                // #gh76 §6 — the server's last word (X-Gina-Retarget / -Reswap /
                                // -Reselect): read once the answer is known to be HTML, before
                                // the target fork and before `beforeswap`, so a listener still
                                // has the final say. A JSON answer never reaches this read.
                                applyResponseOverrides(xhr, sendCtx, $target, id);

                                // #gh76 §6 — a Retarget that cannot be honoured: no swap, nowhere
                                // (the popin included) — the server plainly meant somewhere else,
                                // or the answer came from another origin, which may not choose.
                                // The handler still receives the answer, and out-of-band elements
                                // still land below: they are addressed by id, not by the target.
                                if ( sendCtx.overrides && sendCtx.overrides.retarget && !sendCtx.overrides.retarget.applied ) {
                                    var parsedRefused = parseXhrHtmlAnswer(result.content);
                                    result = {
                                        contentType : result.contentType,
                                        content     : result.content,
                                        status      : result.status,
                                        data        : parsedRefused.data,
                                        view        : parsedRefused.view,
                                        target      : null,
                                        swap        : sendCtx.swap,
                                        swapped     : false,
                                        reason      : 'retargetError',
                                        overrides   : sendCtx.overrides
                                    };
                                }
                                // #gh76 slice 2 — a DECLARED target wins over containment: the
                                // answer is swapped into the element captured at submit (inside
                                // or outside a popin), bound, and delivered with the richer
                                // payload; the shared tail below emits `success`.
                                else if ( sendCtx.target ) {
                                    result = applySwap(sendCtx, $form, $target, id, hFormIsRequired, result);
                                }
                                // if hasPopinHandler & popinIsBinded
                                else if ( typeof(gina.popin) != 'undefined' && gina.hasPopinHandler ) {
                                    // #gh76 — the answer goes to the popin the form was captured
                                    // in at submit, while it is still open and still contains the
                                    // form; anything else is the legacy handler-only payload.
                                    // Never "the active popin": that routed a PAGE form's answer
                                    // into an open popin (content replaced) or a loading one (a
                                    // false 422, `Popin x is not open !`), and with two popins
                                    // open picked the first registered one.
                                    $popin = popinStillContaining(sendCtx.popin, $target);
                                    warnIfOldRuleRouted(sendCtx.popin, $popin, $target, 'answer');

                                    if ($popin) {

                                        // #B1189 — written into the popin (out-of-band elements included)
                                        // only when the answer comes from the page's site, read as for a
                                        // link (utils/events.js isPopinAnswerAllowed); otherwise nothing
                                        // is written and error.<id> fires
                                        if ( !isPopinAnswerAllowed(xhr, options.url) ) {
                                            result = refusePopinAnswer(xhr, options.url, $popin.name, 'form');
                                            $form.eventData.error = result;
                                            triggerEvent(gina, $target, 'error.' + id, result);
                                            if (hFormIsRequired)
                                                triggerEvent(gina, $target, 'error.' + id + '.hform', result);
                                            return;
                                        }

                                        // #B575 — ONE tolerant parse: the hidden inputs are a dev-mode
                                        // transport (spliced only under NODE_ENV_IS_DEV), so outside
                                        // dev mode they are absent — dereferencing them threw inside
                                        // this try and surfaced as a false 422 error callback, and the
                                        // popin was never loaded
                                        var parsedAnswer = parseXhrHtmlAnswer(result.content);
                                        XHRData = parsedAnswer.data;
                                        XHRView = parsedAnswer.view;
                                        // update toolbar
                                        try {
                                            // update data tab
                                            if ( gina && envIsDev && typeof(window.ginaToolbar) && XHRData ) {
                                                window.ginaToolbar.update("data-xhr", XHRData);
                                            }

                                            // update view tab
                                            if ( gina && envIsDev && typeof(window.ginaToolbar) && XHRView ) {
                                                window.ginaToolbar.update("view-xhr", XHRView);
                                            }

                                        } catch (err) {
                                            throw err
                                        }

                                        // #gh76 slice 3 — out-of-band elements are swapped into the PAGE
                                        // before the popin receives what is left; an EMPTY remainder means
                                        // nothing was addressed to the popin, so it is left as it is
                                        // (loading '' would blank the open dialog and unbind its form —
                                        // measured). The popin payload below is untouched: the oob
                                        // results reach the consumer through the events.
                                        var popinContent = result.content, oobRunPopin = null;
                                        if ( typeof(result.content) == 'string' && result.content.indexOf('data-gina-swap-oob') > -1 ) {
                                            oobRunPopin = applyOobSwaps(parsedAnswer.doc, { $target: $target, id: id, hFormIsRequired: hFormIsRequired, gina: gina });
                                            warnOobRefusals(id, oobRunPopin.list);
                                            popinContent = parsedAnswer.doc.body.innerHTML;
                                            if ( oobRunPopin.rebindSelf ) sendCtx.rebindSelf = true;
                                        }
                                        if ( oobRunPopin === null || popinContent.trim() !== '' ) {
                                            $popin.loadContent(popinContent);
                                        }

                                        // the parsed xhr-data in dev mode, delivered VERBATIM, or
                                        // an object carrying the status outside dev mode where the
                                        // transport inputs are absent (the handler contract is "an
                                        // object", never null). The parsed data is never mutated:
                                        // injecting a `status` key into the action's own data would
                                        // change the payload every contained form already receives.
                                        result = XHRData || { status: xhr.status };
                                        // #B571 — this branch returned after the bare event, so the
                                        // DECLARED success callback (bound to the `.hform` channel by
                                        // listenToXhrEvents) never ran for a form answering into a
                                        // popin; mirror the shared tail below, eventData included.
                                        $form.eventData.success = result;
                                        triggerEvent(gina, $target, 'success.' + id, result);

                                        if (hFormIsRequired)
                                            triggerEvent(gina, $target, 'success.' + id + '.hform', result);

                                        // #gh76 slice 3 — an oob swap that replaced the submitting form
                                        // (the popin left as it was) binds the same-id replacement now,
                                        // exactly as the shared tail below does
                                        if ( sendCtx.rebindSelf ) {
                                            finalizeSelfReplacement($target, id);
                                        }
                                        return;
                                    }
                                }

                                // #gh76 slice 3 — the legacy path (no declared target, not inside a
                                // popin): the raw answer still goes to the handler, inserted nowhere,
                                // but its out-of-band elements are swapped into the page first (htmx:
                                // "out of band items will still be processed"). `content` stays raw;
                                // `remainder` is what to insert, `oob` what was handled.
                                if ( !sendCtx.target && typeof(result.content) == 'string' && result.content.indexOf('data-gina-swap-oob') > -1 ) {
                                    var parsedLegacy = parseXhrHtmlAnswer(result.content);
                                    var oobRunLegacy = applyOobSwaps(parsedLegacy.doc, { $target: $target, id: id, hFormIsRequired: hFormIsRequired, gina: gina });
                                    warnOobRefusals(id, oobRunLegacy.list);
                                    result.oob       = oobRunLegacy.list;
                                    result.remainder = parsedLegacy.doc.body.innerHTML;
                                    if ( oobRunLegacy.rebindSelf ) sendCtx.rebindSelf = true;
                                }
                                // #gh76 §6 — an override the server sent to a target-less form
                                // (ignored, `reason: 'noTarget'`) is still reported to the handler;
                                // the popin path's parsed data is delivered verbatim and carries none
                                if ( !sendCtx.target && sendCtx.overrides && typeof(result.overrides) == 'undefined' ) {
                                    result.overrides = sendCtx.overrides;
                                }
                            }

                            $form.eventData.success = result;

                            XHRData = result;
                            // update toolbar
                            if ( gina && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar && XHRData ) {
                                try {
                                    // don't refresh for html datas
                                    if ( envIsDev && typeof(XHRData) != 'undefined' && !/\/html|\/json/.test(contentType) ) {
                                        window.ginaToolbar.update("data-xhr", XHRData);
                                    }

                                } catch (err) {
                                    throw err
                                }
                            }

                            // intercepts upload
                            if ( /^gina\-upload/i.test(id) )
                                onUpload(gina, $target, 'success', id, result);

                            // intercepts result.popin & popin redirect (from SuperController::redirect() )
                            var isXhrRedirect = false;
                            if (
                                typeof(result.isXhrRedirect) != 'undefined'
                                && /^true$/i.test(result.isXhrRedirect)
                            ) {
                                isXhrRedirect = true;
                            }
                            if (
                                typeof(gina.popin) != 'undefined'
                                && gina.hasPopinHandler
                                && typeof(result.popin) != 'undefined'
                                ||
                                typeof(gina.popin) != 'undefined'
                                && gina.hasPopinHandler
                                && typeof(result.location) != 'undefined'
                                && isXhrRedirect
                            ) {
                                // #gh76 — route by the SUBMITTING form's popin, never by "the
                                // active popin". A name-less `result.popin` directive (`close`,
                                // `url`) is the one case where the server addresses "the open
                                // popin" explicitly — only a route the app declared as popin
                                // context produces it — so it keeps the open-only fallback; a
                                // plain `location` redirect was chosen by the server BECAUSE it
                                // saw no popin context, so from a page form it falls through to
                                // the page redirect below instead of loading into a popin the
                                // form is not inside.
                                $popin = sendCtx.popin
                                      || ( ( typeof(result.popin) != 'undefined' ) ? gina.popin.getActivePopin() : null );
                                if ( !$popin && typeof(result.popin) == 'undefined' ) {
                                    warnIfOldRuleRouted(sendCtx.popin, $popin, $target, 'redirect');
                                }
                                if ( !$popin && typeof(result.popin) != 'undefined' ) {
                                    if ( typeof(result.popin.name) == 'undefined' ) {
                                        // a name-less `close` with nothing open to close is a no-op,
                                        // not an error: getActivePopin() no longer resolves a not-open
                                        // popin for that close() to no-op on (#gh76 §8(a)); only an
                                        // actual resolve still throws
                                        if ( typeof(result.popin.close) == 'undefined' ) {
                                            throw new Error('To get a `$popin` instance, you need at list a `popin.name`.');
                                        }
                                    } else {
                                        $popin = gina.popin.getPopinByName(result.popin.name);
                                        if ( !$popin ) {
                                            throw new Error('Popin with name: `'+ result.popin.name +'` not found.')
                                        }
                                    }
                                }

                                if (
                                    typeof(result.popin) != 'undefined'
                                    && typeof(result.popin.close) != 'undefined'
                                ) {
                                    // #gh76 — `$popin` is null when nothing is open to close
                                    if ($popin) {
                                        $popin.isRedirecting = false;
                                        $popin.close();
                                    }
                                    var _reload = (result.popin.reload) ? result.popin.reload : false;
                                    if ( !result.popin.location && !result.popin.url) {
                                       delete result.popin;
                                       // only exception
                                       if (_reload) {
                                        result.popin = { reload: _reload };
                                       }
                                    }
                                }

                                if (
                                    typeof(result.popin) != 'undefined'
                                    && typeof(result.popin.location) != 'undefined'
                                    ||
                                    typeof(result.popin) != 'undefined'
                                    && typeof(result.popin.url) != 'undefined'
                                    ||
                                    typeof(result.location) != 'undefined'
                                    && isXhrRedirect
                                ) {
                                    var popinName = null;
                                    if ( $popin ) {
                                        popinName = $popin.name; // by default
                                        $popin.isRedirecting = true;
                                    }

                                    var _target = '_self'; // by default
                                    if ( typeof(result.popin) != 'undefined' && typeof(result.popin.target) != 'undefined' ) {
                                        if ( /^(blank|self|parent|top)$/ ) {
                                            result.popin.target = '_'+result.popin.target;
                                        }
                                        _target = result.popin.target
                                    }

                                    //var popinUrl = (typeof(result.popin) != 'undefined') ? result.popin.location : result.location;
                                    var popinUrl = result.location || result.popin.location || result.popin.url;
                                    var _popinLoadHandle = null;
                                    if (
                                        typeof(result.popin) != 'undefined'
                                        && typeof(result.popin.name) != 'undefined'
                                        && popinName != result.popin.name
                                    ) {
                                        if ($popin && $popin.isOpen) {
                                            // Let the close actually run: `isRedirecting` was set just
                                            // above and popinClose() ignores a redirecting popin — same
                                            // reset-then-close idiom as the `result.popin.close` branch.
                                            $popin.isRedirecting = false;
                                            $popin.close();
                                        }

                                        popinName = result.popin.name;
                                        $popin = gina.popin.getPopinByName(popinName);
                                        if ( !$popin ) {
                                            throw new Error('Popin with name `'+ popinName+'` not found !');
                                        }
                                        console.debug('Validator::Popin now redirecting [1-c]');
                                        _popinLoadHandle = $popin.load($popin.name, popinUrl, $popin.options);
                                    } else if ($popin) {
                                        console.debug('Validator::Popin now redirecting [1-d]');
                                        if ($popin && $popin.isOpen)
                                            $popin.close();
                                        _popinLoadHandle = $popin.load($popin.name, popinUrl, $popin.options);
                                    }
                                    if ($popin && !$popin.isOpen) {
                                        // Content-first: arm the popin's `loaded.<id>` listener through
                                        // the load handle so the response body is injected before the
                                        // popin opens. Replaces a blind 50 ms open that raced the load —
                                        // a faster XHR fired the popin's `loaded` event with no listener
                                        // armed (body lost, popin opened empty), a slower one opened an
                                        // empty popin first. No handle means the load could not start
                                        // (e.g. CORS unsupported): the popin stays closed and the load's
                                        // own `error.<id>` event is the only signal.
                                        if ( _popinLoadHandle && typeof(_popinLoadHandle.open) != 'undefined' ) {
                                            _popinLoadHandle.open();
                                        }
                                        return;
                                    }
                                }
                            }

                            triggerEvent(gina, $target, 'success.' + id, result);

                            if (hFormIsRequired)
                                triggerEvent(gina, $target, 'success.' + id + '.hform', result);

                            // #gh76 slice 2 — a swap that replaced or removed the SUBMITTING form
                            // kept its listeners until the events above were delivered; its
                            // replacement (same id) is bound only now
                            if ( sendCtx.rebindSelf ) {
                                finalizeSelfReplacement($target, id);
                            }

                        } catch (err) {

                            // #B1083 — an answer came back and handling it failed (a JSON body
                            // that does not parse, …): not a transport failure, so
                            // `transportError: false`, and `contentType` says what came back.
                            result = {
                                status:  422,
                                error : err.message,
                                stack : err.stack,
                                transportError : false,
                                contentType : contentType

                            };

                            $form.eventData.error = result;


                            XHRData = result;
                            // update toolbar
                            if ( gina && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar && XHRData ) {
                                try {

                                    if ( envIsDev && typeof(XHRData) != 'undefined' ) {
                                        window.ginaToolbar.update("data-xhr", XHRData);
                                    }

                                } catch (err) {
                                    throw err
                                }
                            }

                            // intercept upload
                            if ( /^gina\-upload/i.test(id) )
                                onUpload(gina, $target, 'error', id, result);

                            triggerEvent(gina, $target, 'error.' + id, result);

                            if (hFormIsRequired)
                                triggerEvent(gina, $target, 'error.' + id + '.hform', result);
                        }



                        // handle redirect
                        if ( typeof(result) != 'undefined' && typeof(result.location) != 'undefined' ) {
                            window.location.hash = ''; //removing hashtag

                            // if ( window.location.host == gina.config.hostname && /^(http|https)\:\/\//.test(result.location) ) { // same origin
                            //     result.location = result.location.replace( new RegExp(gina.config.hostname), '' );
                            // } else { // external - need to remove `X-Requested-With` from `options.headers`
                                result.location = (!/^http/.test(result.location) && !/^\//.test(result.location) ) ? location.protocol +'//' + result.location : result.location;
                            //}
                            // isProxyHost ?
                            if (
                                result.location.replace(/^http(.*)\:\d+/, '$1').replace(/^\:\/\//, '').split(/\//g)[0] == gina.config.hostname
                                && gina.config.hostname == window.location.host
                            ) {
                                result.location = location.protocol  + result.location.replace(/^http(.*)\:\d+/, '$1').replace(/^\:/, '')
                            }

                            return setTimeout(() => {
                                window.location.href = result.location;
                            }, redirectDelay);
                        }

                    } else if ( xhr.status != 0) {
                        // XHR Error
                        // #B1083 — the server answered, so the request did not fail in transit:
                        // `transportError: false` (the forms guide's contract; refuseSend's payload
                        // carries it too), and `contentType` says what the answer is (its header as the
                        // browser reads it, `null` when none), so a handler can tell a proxy's page in
                        // `message` from a message the application wrote. On the normal path a JSON
                        // body keeps its own keys (`merge(body, result)` keeps the target's).
                        // was: result = { 'status': xhr.status };
                        result = { 'status': xhr.status, 'transportError': false, 'contentType': contentType };
                        // handling blob xhr error
                        if ( /blob/.test(xhr.responseType) ) {

                            blob = new Blob([this.response], { type: 'text/plain' });

                            var reader = new FileReader(), blobError = '';


                            // This fires after the blob has been read/loaded.
                            reader.addEventListener('loadend', (e) => {

                                if ( /string/i.test(typeof(e.srcElement.result)) ) {
                                    blobError += e.srcElement.result;
                                    // try {
                                    //     result = merge( result, JSON.parse(blobError) )
                                    // } catch (err) {
                                    //     result = merge(result, err)
                                    // }

                                } else if ( typeof(e.srcElement.result) == 'object' ) {
                                    result = merge(result, e.srcElement.result)
                                } else {
                                    result.message += e.srcElement.result
                                }

                                // once ready
                                if ( /2/.test(reader.readyState) ) {

                                    if ( /^(\{|\[)/.test( blobError ) ) {
                                        try {
                                            result = merge( result, JSON.parse(blobError) )
                                        } catch(err) {
                                            result = merge(result, err)
                                        }
                                    } else if ( blobError ) {
                                        // #B1083 — an answer sent as an attachment whose body is not
                                        // JSON (a proxy's HTML page, plain text) keeps that body in
                                        // `message`, as the normal case below does; it was dropped.
                                        result.message = blobError;
                                    }

                                    if (!result.message)
                                        delete result.message;
                                    // forward appplication errors to validator when available
                                    $form.eventData.error = result;

                                    // update toolbar
                                    XHRData = result;
                                    if ( gina && envIsDev && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar && XHRData ) {
                                        try {
                                            // update toolbar
                                            window.ginaToolbar.update('data-xhr', XHRData );

                                        } catch (err) {
                                            throw err
                                        }
                                    }

                                    // intercept upload
                                    if ( /^gina\-upload/i.test(id) )
                                        onUpload(gina, $target, 'error', id, result);

                                    triggerEvent(gina, $target, 'error.' + id, result);
                                    if (hFormIsRequired)
                                        triggerEvent(gina, $target, 'error.' + id + '.hform', result);

                                    return;
                                }


                            });

                            // Start reading the blob as text.
                            reader.readAsText(blob);

                        } else { // normal case

                            if ( /^(\{|\[)/.test( xhr.responseText ) ) {

                                try {
                                    result = merge(JSON.parse(xhr.responseText), result )
                                } catch (err) {
                                    result = merge(err, result)
                                }

                            } else if ( typeof(xhr.responseText) == 'object' ) {
                                result = merge(xhr.responseText, result)
                            } else {
                                result.message = xhr.responseText
                            }

                            // xhr error response (caching)
                            //$form.eventData.error = result;
                            // Forward appplication errors to forms.errors when available
                            // This api error is meant for the Frontend Validation Errors Handling
                            if ( typeof(result) != 'undefined' && typeof(result.error) != 'undefined' &&  result.fields && typeof(result.fields) == 'object') {

                                var apiMessage = ( typeof(result.message) != 'undefined') ? result.message : null;
                                var newResultfields = {};
                                for (let f in result.fields) {
                                    let errorObject = {};
                                    errorObject[f] = {};
                                    errorObject[f].isApiError = result.fields[f];
                                    if ( apiMessage && !errorObject[f].isApiError) {
                                        errorObject[f].isApiError = result.error; // Generic error
                                    }
                                    newResultfields[f] = errorObject[f];
                                    handleErrorsDisplay($form.target, errorObject, data, f);

                                }
                                result.fields = newResultfields
                            }
                            $form.eventData.error = result;


                            // update toolbar
                            XHRData = result;
                            if ( gina && envIsDev && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar && XHRData ) {
                                try {
                                    // update toolbar
                                    window.ginaToolbar.update('data-xhr', XHRData );

                                } catch (err) {
                                    throw err
                                }
                            }


                            // intercept upload
                            if ( /^gina\-upload/i.test(id) )
                                onUpload(gina, $target, 'error', id, result);

                            triggerEvent(gina, $target, 'error.' + id, result);
                            if (hFormIsRequired)
                                triggerEvent(gina, $target, 'error.' + id + '.hform', result);



                        }


                    } else if ( xhr.readyState == 4 && xhr.status === 0 ) {
                        // #B447 — TRANSPORT-layer failure: network down, connection
                        // refused, DNS gone, the server process restarting. XHR settles
                        // at readyState 4 with status 0, which fails BOTH `/^2/.test()`
                        // and `status != 0` above. This arm existed but was commented
                        // out and there was no trailing `else`, so neither `error.<id>`
                        // nor `error.<id>.hform` was emitted — and `error.<id>.hform` is
                        // exactly what `data-gina-form-event-on-submit-error` registers
                        // (see listenToXhrEvents), so a consumer's declared submit-error
                        // handler was silent for the failure it most needs to cover.
                        // The `loadend` fail-safe still released the trigger, so the form
                        // spun, re-enabled, and said nothing.
                        //
                        // Shape mirrors the sibling `xhr.ontimeout` handler below rather
                        // than the old commented block: same 408 + `error` key (the
                        // codebase convention for a client-side XHR failure, also used by
                        // utils/events.js), same #B175
                        // removeAttribute, same onUpload branch. 408 keeps range-checking
                        // handlers (`status >= 400`) working; `transportError` is what
                        // distinguishes this from a genuine timeout, which matters because
                        // `ontimeout` emits a bare 408 for a different failure.
                        //
                        // The stash goes to eventData.ERROR, not .onerror: the three
                        // sibling arms in this same readyState chain all write .error,
                        // it is what the readers actually look at (utils/events.js and
                        // the validate handler), and it is the key the pre-validation
                        // cleanup deletes. The on* keys the ontimeout/onprogress
                        // handlers use are written but never read.
                        result = {
                            'status'        : 408,
                            'transportError': true,
                            // #B724 (gh#83 part 1) — a status-0 settle also fires for a 413
                            // arriving mid-send over HTTP/2 and for a navigation that aborted
                            // the request, both of which DID reach the server. `reason` lets a
                            // submit-error handler tell an unload-abort (benign) from a real
                            // transport failure; the text is overridable + honest (see a11yLabel).
                            'reason'        : _pageIsUnloading ? 'unload' : 'transport',
                            'error'         : a11yLabel('transportError')
                        };

                        $form.eventData.error = result;
                        // #B175 — remove, never setAttribute(..., false)
                        $form.target.removeAttribute('data-gina-form-loading');

                        XHRData = result;
                        // update toolbar
                        if ( gina && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar && XHRData ) {
                            try {
                                if ( envIsDev && typeof(XHRData) != 'undefined' && /\/html/.test(contentType) ) {
                                    window.ginaToolbar.update("data-xhr", XHRData);
                                }
                            } catch (err) {
                                throw err
                            }
                        }

                        // intercept upload
                        if ( /^gina\-upload/i.test(id) ) {
                            onUpload(gina, $target, 'error', id, result);
                        }

                        triggerEvent(gina, $target, 'error.' + id, result);

                        if (hFormIsRequired)
                            triggerEvent(gina, $target, 'error.' + id + '.hform', result);

                        return;
                    }
                }

            };

            // catching request progress
            xhr.onprogress = function(event) {

                var percentComplete = '0';
                if (event.lengthComputable) {
                    percentComplete = event.loaded / event.total;
                    percentComplete = parseInt(percentComplete * 100);

                }

                //var percentComplete = (event.position / event.totalSize)*100;
                var result = {
                    'status': 100,
                    'progress': percentComplete
                };

                //console.debug('xhr progress ', percentComplete);

                $form.eventData.onprogress = result;

                triggerEvent(gina, $target, 'progress.' + id, result)
            };

            // #R8 — catching upload (client-to-server) wire progress for staged uploads.
            // Reassigned on EVERY send: `xhr` is a module-scoped singleton (created once,
            // then reused across sends), so a stale handler would replay the previous
            // send's closure — wrong `id`, wrong form — on later sends. The fresh
            // assignment below (mirroring onreadystatechange/onprogress/ontimeout)
            // prevents that. Dispatches on its own `uploadProgress.<id>` channel — the
            // response-side (download) channel above is separate and untouched.
            if ( typeof(xhr.upload) != 'undefined' && xhr.upload ) {
                // snapshot the staged file names once per send — the payload's
                // per-request identity: ONE request carries ALL files of a selection,
                // so progress is per-request (aggregate), not per-file
                var uploadFileNames = [];
                if ( isUploadXhr && data instanceof FormData ) {
                    for (var [uploadFileKey, uploadFileValue] of data.entries()) {
                        if (uploadFileValue instanceof File) {
                            uploadFileNames.push(uploadFileValue.name);
                        }
                    }
                }
                xhr.upload.onprogress = function(event) {
                    // staged uploads only (`gina-upload-*` virtual forms)
                    if (!isUploadXhr) return;

                    var percentComplete = null; // null means indeterminate (length not computable)
                    if ( event.lengthComputable && event.total > 0 ) {
                        percentComplete = event.loaded / event.total;
                        percentComplete = parseInt(percentComplete * 100);
                    }

                    var result = {
                        'status'            : 100,
                        'progress'          : percentComplete,
                        'loaded'            : event.loaded,
                        'total'             : event.total,
                        'lengthComputable'  : event.lengthComputable,
                        'files'             : uploadFileNames
                    };

                    $form.eventData.uploadProgress = result;

                    // declarative indicator (opt-in by element presence)
                    updateUploadProgressIndicator(
                        ($target.uploadProperties) ? $target.uploadProperties.progressContainer : null,
                        (percentComplete === null) ? 'indeterminate' : 'uploading',
                        result
                    );

                    triggerEvent(gina, $target, 'uploadProgress.' + id, result);
                    if (uploadProgressHFormIsRequired)
                        triggerEvent(gina, $target, 'uploadProgress.' + id + '.hform', result);
                };

                // #R8 — bytes-done → server post-processing window. onloadend is the
                // final upload-phase event (fires on success AND on abort/error/timeout),
                // so it robustly marks "sending finished" even when a browser omits the
                // final onprogress at loaded==total. Advance the indicator STATE only —
                // updateUploadProgressIndicator's `processing` branch leaves value/max/the
                // percent attribute exactly as the last onprogress left them, so a styled
                // (appearance:none) determinate bar stays visually full instead of
                // regressing to an empty track. onUpload later flips complete/error at the
                // response chokepoint, cleanly overwriting `processing`.
                xhr.upload.onloadend = function() {
                    if (!isUploadXhr) return;
                    updateUploadProgressIndicator(
                        ($target.uploadProperties) ? $target.uploadProperties.progressContainer : null,
                        'processing'
                    );
                };
            }

            // catching timeout
            xhr.ontimeout = function (event) {
                result = {
                    'status': 408,
                    'error': 'Request Timeout'
                };

                $form.eventData.ontimeout = result;

                // #B175: remove the attribute — `setAttribute(..., false)`
                // wrote the string "false", which is attribute-PRESENT and
                // truthy for any presence or non-empty-string check.
                // was: $form.target.setAttribute('data-gina-form-loading', false);
                $form.target.removeAttribute('data-gina-form-loading');

                // intercept upload
                if ( /^gina\-upload/i.test(id) ) {
                    onUpload(gina, $target, 'error', id, result);
                }

                triggerEvent(gina, $target, 'error.' + id, result);

                if (hFormIsRequired)
                    triggerEvent(gina, $target, 'error.' + id + '.hform', result);
            };


            // sending
            // #B758 — a no-data send() no longer reads `event.detail.data` from the implicit
            // global `event`: outside a dispatch it is undefined, so the call threw here, after
            // `isSending` was claimed above, and left the form in sending. A no-data call now
            // takes the empty-body branch below; nothing in gina calls send() without data.
            // was: if (!data)
            // was:     data = event.detail.data;

            if (data) {

                var hasBinaries = false;

                if ( typeof(data) == 'object' ) {

                    var binaries    = []
                        , b         = 0
                        , newData   = {};

                    try {
                        if ( !(data instanceof FormData) ) {
                            data = JSON.stringify(data)
                        } else {
                            // #B758 — the group comes from the file input this virtual upload form
                            // stages for (`uploadProperties.uploadTriggerId`), not from the implicit
                            // global `event`: the picker and the dropzone call send() inside that
                            // input's change dispatch, but a direct `$forms[<virtual id>].send(formData)`
                            // ran outside any dispatch (a TypeError, reported as a staging error) or
                            // inside an unrelated one (that event's element's group, silently).
                            // was: var uploadGroup   = event.currentTarget.getAttribute('data-gina-form-upload-group') || 'untagged';
                            var $uploadGroupInput = ( $target.uploadProperties && $target.uploadProperties.uploadTriggerId )
                                ? document.getElementById($target.uploadProperties.uploadTriggerId)
                                : null;
                            var uploadGroup   = ( $uploadGroupInput && $uploadGroupInput.getAttribute('data-gina-form-upload-group') ) || 'untagged';
                            // #B1276 — the empty list slots this FormData may open (nestBracketNotationKey)
                            var nestBudget    = { n: 1000 };
                            for (var [key, value] of data.entries() ) {
                                // file upload case
                                if (value instanceof File) {
                                    if (!hasBinaries)
                                        hasBinaries = true;

                                    binaries[b] = {
                                        key: key,
                                        group: uploadGroup, // `untagged` by default
                                        file: value,
                                        bin: ''
                                    };

                                    ++b;
                                } else if ( key.split('[', 66).length > 65 ) {
                                    // #B1300 — more than 64 `[`: dropped, as the server does (see nestBracketNotationKey)
                                    continue;
                                } else if ( /^(.*)\[(.*)\]/.test(key) ) {
                                    // #B92 — nest bracket-notation names per entry, mirroring the
                                    // declarative formatDataFromString/parseObject expansion so
                                    // `item[0][id]` arrives as `item: [ { id } ]` (not a literal
                                    // JSON key). Values stay VERBATIM (no decode/coerce) — #B28.
                                    newData = nestBracketNotationKey(newData, key.replace(/\]/g, '').split(/\[/g), 0, value, nestBudget);
                                } else {
                                    newData[key] = value
                                }
                            }
                        }


                        if (hasBinaries && binaries.length > 0) {

                            // We need a separator to define each part of the request
                            var boundary = '--ginaWKBoundary' + uuid();

                            // #B92-adjacent — non-file fields ride the multipart body as
                            // standard text parts. They were silently dropped on this branch:
                            // processFiles() assembles file parts only, and newData was never
                            // consumed once the FormData carried a File.
                            return processFiles(binaries, boundary, buildMultipartFieldParts(data, boundary), 0, function onComplete(err, data, done) {

                                if (err) {
                                    //throw err
                                    // intercept upload
                                    if ( /^gina\-upload/i.test(id) )
                                        onUpload(gina, $target, 'error', id, err);

                                    // #gh76 slice 4 — this send never reaches the wire, so its
                                    // `loadend` never fires: release what it held disabled here.
                                    // The coordination slot needs nothing — it is claimed after
                                    // `xhr.send()`, which this branch never reaches.
                                    releaseDisabledElts(sendCtx.disabledElts);
                                    sendCtx.disabledElts = null;

                                    triggerEvent(gina, $target, 'error.' + id, err);

                                    if (hFormIsRequired)
                                        triggerEvent(gina, $target, 'error.' + id + '.hform', err);
                                } else {

                                    if (done) {
                                        xhr.setRequestHeader('Content-Type', 'multipart/form-data; boundary=' + boundary);
                                        xhr.send(data);
                                        claimSyncSlot(); // #gh76 slice 4 — after send(): a throw leaves no wedged key

                                        $form.sent = true;
                                        if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                                            // update toolbar
                                            if (!gina.forms.sent)
                                                gina.forms.sent = {};

                                            var objCallback = {
                                                id      : id,
                                                sent    : data
                                                //sent    : ( typeof(data) == 'string' ) ? JSON.parse(data) : data
                                            };

                                            window.ginaToolbar.update('forms', objCallback);
                                        }
                                    }

                                    done = false;

                                    return false;
                                }
                            });

                        } else if ( typeof(newData) != 'undefined' && newData.count() > 0 ) { // without file
                            data = JSON.stringify(newData)
                        }


                    } catch (err) {
                        // intercept upload
                        if ( /^gina\-upload/i.test(id) )
                            onUpload(gina, $target, 'error', id, err);

                        triggerEvent(gina, $target, 'error.' + id, err);

                        if (hFormIsRequired)
                            triggerEvent(gina, $target, 'error.' + id + '.hform', err);
                    }
                }
                //console.debug('sending -> ', data);
                if (!hasBinaries) {
                    // #FORMCT — the non-binary body is JSON (JSON.stringify'd above). Honor an
                    // EXPLICIT form `enctype` if set; otherwise send application/json — NOT the
                    // urlencoded default — or the server url-decodes the JSON body ('+' -> space,
                    // decodeURIComponent) and corrupts values such as email "+aliases".
                    var explicitEnctype = $target.getAttribute('enctype');
                    var sendContentType = (explicitEnctype && explicitEnctype != '')
                        ? explicitEnctype
                        : ( (typeof(data) == 'string' && /^[\[{]/.test(data.trim()))
                            ? 'application/json; charset=UTF-8'
                            : enctype );
                    if (typeof (sendContentType) != 'undefined' && sendContentType != null && sendContentType != '') {
                        xhr.setRequestHeader('Content-Type', sendContentType);
                    }
                    xhr.send(data)
                    claimSyncSlot(); // #gh76 slice 4
                }

            } else {

                if ( typeof(enctype) != 'undefined' && enctype != null && enctype != ''){
                    xhr.setRequestHeader('Content-Type', enctype);
                }
                xhr.send()
                claimSyncSlot(); // #gh76 slice 4
            }

            $form.sent = true;
            if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                // update toolbar
                if (!gina.forms.sent)
                    gina.forms.sent = {};

                var objCallback = {
                    id      : id,
                    sent    : ( typeof(data) == 'string' ) ? JSON.parse(data) : data
                };

                window.ginaToolbar.update('forms', objCallback);
            }
        }
    }

    /**
     * updateUploadProgressIndicator - #R8
     *
     * Updates the declarative upload-progress indicator of a staged upload
     * (`data-gina-form-upload-progress`, default target id `<fieldId>-progress`).
     * Opt-in by presence: a null id or no matching element is a silent no-op.
     *
     * Behavior by target type:
     * - native `<progress>`: `value`/`max` track uploaded/total bytes; the `value`
     *   attribute is removed while indeterminate (`preparing`, or length not
     *   computable) so the browser renders its native indeterminate animation;
     *   `error` empties the bar (value 0 — NOT indeterminate, whose animation
     *   would read as still working)
     * - any other element: `textContent` shows the integer percentage (`42%`), and
     *   `role="progressbar"` + `aria-valuemin="0"` / `aria-valuemax="100"` /
     *   `aria-valuenow="<percent>"` give it the semantics a native `<progress>` gets
     *   for free (#A11Y7/U2 — without them the indicator is unlabelled text to
     *   assistive tech). `aria-valuenow` tracks `data-gina-upload-progress` exactly:
     *   both are ABSENT while indeterminate and on `error`, because an absent
     *   `aria-valuenow` is how a progressbar signals "unknown" — a stale or zero
     *   value would read as real, stalled progress. A native `<progress>` is left
     *   untouched: it already exposes all of this, and a redundant explicit role
     *   risks overriding the implicit one.
     *
     * Every target also carries two data attributes as styling hooks:
     * `data-gina-upload-progress` (integer percent, absent while indeterminate)
     * and `data-gina-upload-progress-state`
     * (`preparing|uploading|indeterminate|processing|complete|error`). No copy/labels
     * are hardcoded — wording is the consumer's concern (CSS on the state attribute).
     * The `processing` state marks bytes-sent → awaiting-response (server-side
     * post-processing): it advances the state attribute ONLY, leaving value/max/the
     * percent attribute exactly as the last `uploading` update left them, so a styled
     * determinate bar stays visually full (an indeterminate one keeps animating)
     * through the window rather than regressing to an empty track.
     * The `reset` state strips everything this layer ever set on the element.
     *
     * @param {string|null} containerId - resolved indicator element id
     * @param {string} state - `preparing` | `uploading` | `indeterminate` | `processing` | `complete` | `error` | `reset`
     * @param {object} [result] - `uploadProgress` payload (`progress`, `loaded`, `total`) — read for `uploading` only
     *
     * @returns {undefined}
     * */
    var updateUploadProgressIndicator = function(containerId, state, result) {
        if (!containerId) return;
        var $indicator = document.getElementById(containerId);
        if (!$indicator) return; // opt-in by presence

        var isNativeProgress = /^progress$/i.test($indicator.tagName);

        if (state == 'reset') {
            if (isNativeProgress) {
                $indicator.removeAttribute('value');
                $indicator.removeAttribute('max');
            } else {
                $indicator.textContent = '';
            }
            $indicator.removeAttribute('data-gina-upload-progress');
            $indicator.removeAttribute('data-gina-upload-progress-state');
            // #A11Y7/U2 — `reset` strips everything this layer ever set, and the ARIA
            // below is part of "everything": leaving a stale `role="progressbar"` on a
            // cleared element would expose a permanently 0%-looking bar to assistive tech.
            if (!isNativeProgress) {
                $indicator.removeAttribute('role');
                $indicator.removeAttribute('aria-valuemin');
                $indicator.removeAttribute('aria-valuemax');
                $indicator.removeAttribute('aria-valuenow');
            }
            return;
        }

        $indicator.setAttribute('data-gina-upload-progress-state', state);
        // #A11Y7/U2 — a native <progress> already carries implicit progressbar
        // semantics (and its own value/max), so it is deliberately left alone; every
        // other element is text with no role at all until we give it one. The bounds
        // are constant because `data-gina-upload-progress` is already a percentage.
        if (!isNativeProgress) {
            $indicator.setAttribute('role', 'progressbar');
            $indicator.setAttribute('aria-valuemin', '0');
            $indicator.setAttribute('aria-valuemax', '100');
        }

        if (state == 'processing') {
            // #R8 — byte-complete, server still post-processing. Advance the STATE only:
            // leave value/max and the `data-gina-upload-progress` percent exactly as the
            // last `uploading` update left them (a determinate bar stays full; an
            // indeterminate one keeps its native animation). Falling through to the guard
            // below would strip `value` + the percent attribute — the regression this
            // early return prevents (the state attribute is already stamped above).
            return;
        }

        if (state == 'complete') {
            if (isNativeProgress) {
                if ( !$indicator.getAttribute('max') ) {
                    $indicator.max = 100;
                }
                $indicator.value = $indicator.max;
            } else {
                $indicator.textContent = '100%';
            }
            $indicator.setAttribute('data-gina-upload-progress', 100);
            if (!isNativeProgress) {
                $indicator.setAttribute('aria-valuenow', '100');
            }
            return;
        }

        if (state == 'error') {
            if (isNativeProgress) {
                if ( !$indicator.getAttribute('max') ) {
                    $indicator.max = 100;
                }
                $indicator.value = 0;
            } else {
                $indicator.textContent = '';
            }
            $indicator.removeAttribute('data-gina-upload-progress');
            // #A11Y7/U2 — an errored bar is EMPTY, not indeterminate (the native branch
            // above says the same about `value`): drop `aria-valuenow` so assistive tech
            // reports an unknown state rather than a confident 0% that reads as "no
            // progress yet, still working".
            if (!isNativeProgress) {
                $indicator.removeAttribute('aria-valuenow');
            }
            return;
        }

        if ( state == 'preparing' || state == 'indeterminate' || !result || result.progress === null ) {
            if (isNativeProgress) {
                $indicator.removeAttribute('value'); // native indeterminate animation
            }
            $indicator.removeAttribute('data-gina-upload-progress');
            // #A11Y7/U2 — mirrors the `value` removal above: an absent `aria-valuenow`
            // on a progressbar IS the indeterminate signal, so this must track the
            // percent attribute exactly rather than reporting a stale last-known value.
            if (!isNativeProgress) {
                $indicator.removeAttribute('aria-valuenow');
            }
            return;
        }

        // determinate update (`uploading`)
        if (isNativeProgress) {
            $indicator.max      = result.total;
            $indicator.value    = result.loaded;
        } else {
            $indicator.textContent = result.progress + '%';
            $indicator.setAttribute('aria-valuenow', result.progress);
        }
        $indicator.setAttribute('data-gina-upload-progress', result.progress);
    };

    /**
     * updateUploadDropzoneState - #R8 slice 2
     *
     * Updates the drag-and-drop state attribute of a staged-upload dropzone.
     * Opt-in by presence: a null id or no matching element is a silent no-op.
     *
     * The layer only toggles `data-gina-upload-dropzone-state`
     * (`idle` | `over` | `dropped`) - a pure CSS styling hook. No copy/labels
     * are hardcoded: wording is the consumer's concern (CSS on the state
     * attribute). The binding marker (`data-gina-upload-dropzone`, value =
     * the owner input id) is stamped once at bind time by bindUploadDropzone
     * and is never touched here.
     *
     * @param {string|null} dropzoneId - resolved dropzone element id
     * @param {string} state - `idle` | `over` | `dropped`
     *
     * @returns {undefined}
     * */
    var updateUploadDropzoneState = function(dropzoneId, state) {
        if (!dropzoneId) return;
        var $dropzone = document.getElementById(dropzoneId);
        if (!$dropzone) return; // opt-in by presence

        $dropzone.setAttribute('data-gina-upload-dropzone-state', state);
    };

    /**
     * bindUploadDropzone - #R8 slice 2
     *
     * Binds an attribute-marked dropzone element to a staged-upload file
     * input so files dropped on the zone route through the EXACT same
     * staging pipeline as a native picker selection - group tagging,
     * virtual form, staging POST, previews, hidden metadata fields,
     * reset/delete and upload progress - with zero duplicated logic: the
     * drop assigns the dropped `FileList` to the input, then re-fires the
     * input's `change` through triggerEvent (the same synthetic-change
     * idiom the form-reset path already uses). The change handler reads
     * only `currentTarget` off its event, so a synthetic dispatch is
     * indistinguishable from a trusted one on this path.
     *
     * Opt-in and EXPLICIT-ONLY: the input must carry
     * `data-gina-form-upload-dropzone="<elementId>"`. There is deliberately
     * no default id resolution (unlike `-preview` / `-error` / `-progress`):
     * auto-binding a coincidentally-named element would attach drag
     * semantics to markup that may already carry its own drop handling.
     * Absent attribute: fully inert. Attribute present but element
     * missing: console.warn + inert.
     *
     * Contract on the dropzone element:
     * - `data-gina-upload-dropzone` (value = owner input id): binding
     *   marker, stamped once. Also the first-wins guard - a zone serves
     *   exactly one input; a second input naming the same zone warns and
     *   is skipped, while the same owner re-binding (form re-bind cycles)
     *   is a silent no-op.
     * - `data-gina-upload-dropzone-state`: `idle` (bound, no drag) ->
     *   `over` (a file drag hovers the zone) -> `dropped` (files dropped,
     *   upload in flight) -> back to `idle` at the same chokepoints that
     *   finalize upload progress (onUpload complete/error) and strip it
     *   (reset/delete removal).
     *
     * Only file drags react (`dataTransfer.types` must carry `Files`):
     * text/link drags fall through untouched. Multi-file drops on a
     * non-`multiple` input keep the FIRST file only (console.warn) - the
     * graceful client mirror of the single-file native picker; configured
     * upload groups also enforce `isMultipleAllowed` server-side.
     *
     * @param {object} $uploadTrigger - the file `<input>` (HTMLInputElement)
     *
     * @returns {undefined}
     * */
    var bindUploadDropzone = function($uploadTrigger) {
        var dropzoneId = $uploadTrigger.getAttribute('data-gina-form-upload-dropzone') || null;
        if (!dropzoneId) return; // opt-in: explicit id only - no default id

        var $dropzone = document.getElementById(dropzoneId);
        if (!$dropzone) {
            console.warn('[FormValidator][upload] `data-gina-form-upload-dropzone` targets `#'+ dropzoneId +'` but no such element was found: drag-and-drop stays inactive for `#'+ $uploadTrigger.id +'`');
            return;
        }
        // first-wins: a zone serves exactly one input; re-binding by the
        // same owner (form re-bind cycles) is a silent no-op
        var dropzoneOwnerId = $dropzone.getAttribute('data-gina-upload-dropzone');
        if (dropzoneOwnerId) {
            if (dropzoneOwnerId != $uploadTrigger.id) {
                console.warn('[FormValidator][upload] dropzone `#'+ dropzoneId +'` is already bound to `#'+ dropzoneOwnerId +'`: skipping `#'+ $uploadTrigger.id +'`');
            }
            return;
        }
        $dropzone.setAttribute('data-gina-upload-dropzone', $uploadTrigger.id);
        updateUploadDropzoneState(dropzoneId, 'idle');

        // dragenter/dragleave also fire when the pointer crosses the
        // zone's own children - a bare leave handler would flicker the
        // state on every child boundary, hence the depth counter
        var dragDepth = 0;
        var hasFilesPayload = function(event) {
            var types = (event.dataTransfer && event.dataTransfer.types) || null;
            if (!types) return false;
            // `types` is a frozen array (DOMStringList on legacy engines,
            // which lacks .indexOf - hence the borrowed call)
            return ( Array.prototype.indexOf.call(types, 'Files') > -1 );
        };

        addListener(gina, $dropzone, 'dragenter', function(event) {
            if ( !hasFilesPayload(event) ) return; // text/link drags fall through
            event.preventDefault();
            dragDepth++;
            updateUploadDropzoneState(dropzoneId, 'over');
        });

        addListener(gina, $dropzone, 'dragover', function(event) {
            if ( !hasFilesPayload(event) ) return;
            event.preventDefault(); // required, or the browser refuses the drop
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = 'copy';
            }
        });

        addListener(gina, $dropzone, 'dragleave', function(event) {
            if ( !hasFilesPayload(event) ) return;
            if (--dragDepth <= 0) {
                dragDepth = 0;
                updateUploadDropzoneState(dropzoneId, 'idle');
            }
        });

        addListener(gina, $dropzone, 'drop', function(event) {
            if ( !hasFilesPayload(event) ) return; // never swallow non-file drops
            event.preventDefault();
            dragDepth = 0;

            var droppedFiles = event.dataTransfer.files;
            if (!droppedFiles.length) {
                updateUploadDropzoneState(dropzoneId, 'idle');
                return;
            }
            // multi-file drop on a single-file input: keep the FIRST file
            // only - the graceful client mirror of the native single-file
            // picker
            if (droppedFiles.length > 1 && !$uploadTrigger.multiple) {
                console.warn('[FormValidator][upload] '+ droppedFiles.length +' files dropped on `#'+ dropzoneId +'` but `#'+ $uploadTrigger.id +'` is not `multiple`: keeping the first file only');
                var singleFileTransfer = new DataTransfer();
                singleFileTransfer.items.add(droppedFiles[0]);
                droppedFiles = singleFileTransfer.files;
            }
            // route through the staging pipeline: assign, then re-fire
            // `change` exactly like the form-reset path does
            $uploadTrigger.files = droppedFiles;
            updateUploadDropzoneState(dropzoneId, 'dropped');
            triggerEvent(gina, $uploadTrigger, 'change');
        });
    };

    /**
     * getStagedUploadsInFlight — #B726: the staged uploads of a form whose staging request is
     * on the wire.
     *
     * A staged file input points at its virtual `gina-upload-*` form through
     * `data-gina-form-virtual`, written on every selection. That form's record carries `sent`,
     * which `send()` sets only AFTER `xhr.send()` and clears when the request settles (readyState
     * 4 and the `loadend` fail-safe). So `sent` reads true exactly while a staging request is in
     * flight — unlike `isSending`, which is claimed before the request opens and stays true for
     * good when something throws before it is sent.
     *
     * `form.elements` is walked so that a staged input reassociated with `form="<id>"` counts.
     *
     * @inner
     * @param {HTMLFormElement} $formEl - the REAL form (never its virtual upload form)
     * @returns {Array<string>} the ids of the virtual upload forms still in flight; empty when none
     *
     * @example
     * getStagedUploadsInFlight(document.getElementById('profile')); // ['gina-upload-avatar']
     */
    var getStagedUploadsInFlight = function($formEl) {
        var inFlight = [];
        if ( !$formEl || !$formEl.elements ) {
            return inFlight;
        }
        var $controls = $formEl.elements, $control = null, virtualId = null;
        for (var c = 0, cLen = $controls.length; c < cLen; ++c) {
            $control = $controls[c];
            if ( !$control || $control.type != 'file' || typeof($control.getAttribute) != 'function' ) {
                continue;
            }
            virtualId = $control.getAttribute('data-gina-form-virtual');
            if (
                virtualId
                && typeof(instance.$forms[virtualId]) != 'undefined'
                && /^true$/i.test(instance.$forms[virtualId].sent)
                && inFlight.indexOf(virtualId) < 0
            ) {
                inFlight.push(virtualId);
            }
        }
        return inFlight;
    };

    /**
     * holdSubmitForStagedUploads — #B726: make a submit WAIT while one of its form's staged
     * uploads is in flight, instead of posting the upload's still-empty hidden fields.
     *
     * Called at the top of both submit doors, before the payload is collected. When an upload is
     * in flight it records ONE wait on the form's record (`stagedUploadWait`), keeps the busy
     * state the gesture armed, announces the wait once through the form's live region
     * (`a11yLabel('uploadPending')`) and tells the caller to stop. When the last upload settles,
     * `resolveStagedUploadWait` either runs `replay` — which re-enters the same door, so the
     * fields are collected again, now filled — or, if an upload failed, sends nothing.
     *
     * A gesture made while a wait is pending adds nothing; one made when a wait is recorded but
     * nothing is in flight any more drops the wait and goes through.
     *
     * @inner
     * @param {HTMLFormElement} $formEl - the real form being submitted
     * @param {function} replay - re-runs this submit through the door it came in by
     * @returns {boolean} true when the submit must stop here: it is waiting, or a wait is pending
     *
     * @example
     * if ( holdSubmitForStagedUploads($form, function() { $form.requestSubmit(); }) ) {
     *     return; // the submit runs again once the upload settles
     * }
     */
    var holdSubmitForStagedUploads = function($formEl, replay) {
        var formId = ( $formEl && typeof($formEl.getAttribute) == 'function' ) ? $formEl.getAttribute('id') : null;
        var $formRecord = ( formId && typeof(instance.$forms[formId]) != 'undefined' ) ? instance.$forms[formId] : null;
        if ( !$formRecord ) {
            return false;
        }
        var inFlight = getStagedUploadsInFlight($formEl);
        if ( $formRecord.stagedUploadWait ) {
            if ( inFlight.length > 0 ) {
                return true; // one wait per form
            }
            // nothing is on the wire any more: a settle this wait never heard of
            $formRecord.stagedUploadWait = null;
            return false;
        }
        if ( inFlight.length == 0 ) {
            return false;
        }
        $formRecord.stagedUploadWait = { replay: replay, failed: false };
        announceA11yStatus($formEl, a11yLabel('uploadPending'));
        if (envIsDev) {
            try { console.info('[FormValidator][upload] form `#'+ formId +'`: submit waiting for '+ inFlight.length +' staged upload(s) to finish ('+ inFlight.join(', ') +')'); } catch (e) {}
        }
        return true;
    };

    /**
     * noteStagedUploadSettled — #B726: called by `onUpload` for every staging outcome.
     *
     * When the real form has a submit waiting, a failure marks the wait as failed, and the
     * decision is left to a microtask: it runs after the whole XHR settle has finished — the
     * hidden fields filled on success, or the error rendered — and even when the rest of
     * `onUpload` throws. Every outcome of one settle has been recorded by then, including a
     * success that `onUpload` turned into an error.
     *
     * @inner
     * @param {HTMLFormElement|undefined} $formEl - the real form (`uploadProperties.$form`)
     * @param {string} status - `success`, or anything else for a failure
     * @returns {undefined}
     *
     * @example
     * noteStagedUploadSettled(document.getElementById('profile'), 'error');
     */
    var noteStagedUploadSettled = function($formEl, status) {
        var formId = ( $formEl && typeof($formEl.getAttribute) == 'function' ) ? $formEl.getAttribute('id') : null;
        var $formRecord = ( formId && typeof(instance.$forms[formId]) != 'undefined' ) ? instance.$forms[formId] : null;
        if ( !$formRecord || !$formRecord.stagedUploadWait ) {
            return;
        }
        if ( status != 'success' ) {
            $formRecord.stagedUploadWait.failed = true;
        }
        var decide = function onStagedUploadSettled() { resolveStagedUploadWait($formEl); };
        if ( typeof(queueMicrotask) == 'function' ) {
            queueMicrotask(decide);
        } else {
            Promise.resolve().then(decide);
        }
    };

    /**
     * resolveStagedUploadWait — #B726: decide a waiting submit once a staged upload settled.
     *
     * Still waiting while another upload of the form is in flight. Otherwise the wait ends: when
     * every upload succeeded the submit is replayed through its own door; when one failed, or the
     * form has left the page, nothing is sent and the busy state the gesture armed is released —
     * unless the form has a request of its own in flight, whose settle owns that state (#B247).
     * No announcement on a failure: the upload already announced the server's message, and a
     * second write in the same beat would replace it.
     *
     * @inner
     * @param {HTMLFormElement} $formEl - the real form
     * @returns {undefined}
     *
     * @example
     * resolveStagedUploadWait(document.getElementById('profile'));
     */
    var resolveStagedUploadWait = function($formEl) {
        var formId = ( $formEl && typeof($formEl.getAttribute) == 'function' ) ? $formEl.getAttribute('id') : null;
        var $formRecord = ( formId && typeof(instance.$forms[formId]) != 'undefined' ) ? instance.$forms[formId] : null;
        if ( !$formRecord || !$formRecord.stagedUploadWait ) {
            return;
        }
        var wait = $formRecord.stagedUploadWait;
        var isDetached = ( typeof($formEl.isConnected) != 'undefined' && !$formEl.isConnected );
        if ( !isDetached && getStagedUploadsInFlight($formEl).length > 0 ) {
            return;
        }
        $formRecord.stagedUploadWait = null;
        if ( wait.failed || isDetached ) {
            if ( !/^true$/i.test($formRecord.isSending) ) {
                disarmSubmitLoading($formRecord);
            }
            return;
        }
        wait.replay();
    };

    /**
     * onUpload — settles a staged upload: the virtual upload form's request answered (`status`
     * 'success') or failed ('error', a transport failure included). It finalizes the progress
     * indicator and the dropzone, and notes the settle for a submit that waits on it (#B726).
     * On a success the selection takes the file input over (#B960): the preview container is
     * emptied, the delete links of the stored entries the selection replaces go (#B150), its files
     * become the entries the reset and delete links act on (`customFiles`, from `pendingFiles`),
     * the hidden fields are built (see buildUploadHiddenFields) and filled from the answer, each key
     * it carries replacing its field's value (`name` included, #B962), the fields of the indices the
     * input held beyond the new selection are taken out of the form (see removeUploadEntryFields,
     * #B1057), and the previews and reset links are rendered. On a failure the error is shown or announced, and only the pending
     * selection is dropped: the previews, the controls, the entries and the hidden fields stay as
     * they were. The input's value is emptied too, so the same file can be chosen again (#B1059).
     *
     * @inner
     * @private
     * @param {object} gina - the gina client instance
     * @param {HTMLFormElement} $target - the virtual upload form, carrying `uploadProperties`
     * @param {string} status - 'success', or 'error' for every failure path
     * @param {string} id - the virtual upload form's id
     * @param {object} data - the staging answer (`files`), or the failure (`message` / `error`)
     * @returns {void}
     * @throws {Error} when `$target` carries no `uploadProperties`
     *
     * @example
     * onUpload(gina, $uploadForm, 'error', $uploadForm.id, { status: 500, error: 'staging refused' }); // the page stays as it was
     */
    var onUpload = function(gina, $target, status, id, data) {

        var uploadProperties = $target.uploadProperties || null;
        // FYI
        // {
        //     id              : String,
        //     $form           : $Object,
        //     mandatoryFields : Array,
        //     uploadFields    : ObjectList
        //     hasPreviewContainer : Boolean,
        //     previewContainer : $Object,
        //     progressContainer : String|null (#R8 — element id; string, unlike previewContainer)
        // }

        if ( !uploadProperties )
            throw new Error('No uploadProperties found !!');

        // #R8 — finalize the upload-progress indicator: this one chokepoint covers
        // the success path and every error/timeout path routed through onUpload
        updateUploadProgressIndicator(
            uploadProperties.progressContainer || null,
            (status == 'success') ? 'complete' : 'error'
        );
        // #R8 slice 2 — the dropzone (if bound) returns to idle at the same
        // single chokepoint
        updateUploadDropzoneState(uploadProperties.dropzoneContainer || null, 'idle');
        // #B726 — a submit of the real form may be waiting for this upload; it is decided once
        // this whole settle has run (see noteStagedUploadSettled)
        noteStagedUploadSettled(uploadProperties.$form, status);
        // parent form
        // var $mainForm = uploadProperties.$form;
        var $uploadTriger = document.getElementById(uploadProperties.uploadTriggerId);
        var searchArr   = null
            , name      = null
            , $previewContainer     = null
            , files                 = data.files || []
            , $error                = null
        ;
        // the preview container; a success empties it, a failure leaves it as it was (#B960)
        if ( uploadProperties.hasPreviewContainer ) {
            $previewContainer = document.getElementById(uploadProperties.previewContainer.id);
            // was: if ($previewContainer)
            // was:     $previewContainer.innerHTML = '';
        }

        if (uploadProperties.errorField) {
            $error = document.getElementById(uploadProperties.errorField)
        }


        //reset errors
        if ($error)
            $error.style.display = 'none';

        // #B960 — a failed staging drops the selection it carried, and nothing else: the previews,
        // the reset and delete links, the input's entries and the form's hidden fields stay as they were
        if ( status != 'success' && $uploadTriger ) {
            $uploadTriger.pendingFiles = null;
            // #B1059 — the input let go of the failed selection: it kept naming the file, so choosing
            // that same file again fired `cancel` instead of `change` (Chromium) and nothing was staged.
            // A superseded staging never reaches this settle (it ends on its abort), so a newer
            // selection still staging keeps its file.
            $uploadTriger.value = '';
        }

        if ($error && status != 'success') { // handle errors first
           // console.error('[ mainUploadError ] ', status, data)
            var errMsg = data.message || data.error;

            // #B727 — render the server's error message as TEXT, never HTML. A non-JSON
            // error response is kept verbatim as `result.message` (see the XHR response
            // handler), so `innerHTML` here parsed a proxy/WAF HTML error page — or a
            // reflected upload filename (the server rejects a disallowed extension by
            // echoing the name) — as live markup. textContent closes the injection sink;
            // the <p> wrapper is kept for the existing styling + fadeIn.
            $error.textContent = '';
            var _errP = document.createElement('p');
            _errP.textContent = errMsg;
            $error.appendChild(_errP);
            fadeIn($error);
            // #A11Y7/U3 — the container is `display:none` when the text is written and
            // only revealed by the fadeIn above, which is exactly the case where a
            // `role="alert"` on it is unreliable; route through the form's own polite
            // region instead — the same channel field validation errors already use.
            // Announce the RENDERED text, not `errMsg`: the message can carry markup
            // (the url-action checker substitutes `<br>`), and textContent is what a
            // user would actually read.
            if ( $uploadTriger && $uploadTriger.form ) {
                announceA11yError($uploadTriger.form, $error.textContent);
            }
        } else if ( status != 'success' ) {
            // #B731 — no error element. Every error site calls onUpload BEFORE it dispatches
            // `error.<id>` and the declared `data-gina-form-upload-on-error` callback, so the
            // throw this branch held (`new Error(undefined)`: `errMsg` is assigned only in the
            // branch above) cancelled both. The message is announced instead of shown, and the
            // dispatch goes on.
            // was: } else if(!$error && status != 'success') {
            // was:     throw new Error(errMsg)
            var noSlotMsg = data.message || data.error;
            noSlotMsg = ( typeof(noSlotMsg) == 'undefined' || noSlotMsg === null ) ? '' : String(noSlotMsg);
            if ( $uploadTriger && $uploadTriger.form && noSlotMsg != '' ) {
                announceA11yError($uploadTriger.form, noSlotMsg);
            }
            if (envIsDev) {
                try { console.warn('[FormValidator] upload `#'+ uploadProperties.uploadTriggerId +'`: no error element `#'+ uploadProperties.errorField +'`; the staging error is announced, not shown'); } catch (warnErr) {}
            }
        } else {
            // #A11Y7/U2 — success is the other end of the `uploadStarted` transition.
            // It lives in this branch rather than at the indicator chokepoint above so
            // it can never fire alongside the error announcement and overwrite it: a
            // polite region is latest-wins, and a generic "complete" landing on top of
            // a specific server message would lose the message.
            if ( $uploadTriger && $uploadTriger.form ) {
                announceA11yStatus($uploadTriger.form, a11yLabel('uploadComplete'));
            }

            var fieldsObjectList = null
                , $li   = null
                , maxWidth = null
                , ratio = null
            ;
            // #B960 — the preview container is emptied by a success, and only by it: it was emptied
            // before the error and success branches, so a failed staging took the previews of the
            // files the input still held, and any link inside the container, off the page.
            if ($previewContainer)
                $previewContainer.innerHTML = '';
            // #B859 — the staging answer, by file index, on the file input: a reset names the files
            // it removes from these entries (`originalFilename`, and the preview's own when there is
            // one), so a file that got no preview <img> — not an image, no `preview` — is removed too.
            if ( $uploadTriger ) {
                $uploadTriger.stagedFiles = files;
                // #B150 — the delete links of the stored entries this selection replaces go with their
                // entries: the container reset above takes a link placed inside the preview container,
                // never one placed after it, which stayed on the page bound to an entry the input no
                // longer held. Removed as a delete removes a link; its wrapper goes when it is an
                // emptied <li> of the container.
                // #B960 — the selection takes the input over here, when its staging succeeds: the
                // replaced entries are read from the input's entries, its files become the entries
                // the reset and delete links act on, and the form's hidden fields are built for the
                // files the answer names. The change listener used to write the entries, and keep the
                // replaced ones in `_replacedStoredFiles`, and the fields were built at the selection.
                // was: the replaced entries came from $uploadTriger._replacedStoredFiles, then emptied
                var replacedStoredFiles = ( $uploadTriger.customFiles || [] ).filter(function (entry) { return entry && entry.deleteLinkId; });
                // #B1057 — the count of files the input held before this selection takes it over
                var heldFilesCount = ( $uploadTriger.customFiles || [] ).length;
                for (var r = 0, rLen = replacedStoredFiles.length; r < rLen; ++r) {
                    var $replacedLink = document.getElementById(replacedStoredFiles[r].deleteLinkId);
                    if ($replacedLink) {
                        var $replacedItem = $replacedLink.parentNode;
                        $replacedLink.remove();
                        dropEmptyUploadPreviewItem($replacedItem, $previewContainer);
                    }
                }
                // read by onUploadResetOrDelete; no validation rule reads it (the field collection
                // leaves a staged file input out of the fields, #B725)
                $uploadTriger.customFiles = $uploadTriger.pendingFiles || [];
                $uploadTriger.pendingFiles = null;
                if ( $uploadTriger.form ) {
                    uploadProperties.uploadFields = buildUploadHiddenFields($uploadTriger, getUploadFieldPrefix($uploadTriger), files.length, uploadProperties.mandatoryFields, false);
                    // #B1057 — a selection with fewer files than the input held leaves the indices it no
                    // longer has: their fields go, as a reset takes them out (a locked field stays, and a
                    // later, larger selection puts back the ones the page declared). They stayed, so the form
                    // posted the replaced files beside the new ones while the page showed the new ones only.
                    for (var staleIndex = files.length; staleIndex < heldFilesCount; ++staleIndex) {
                        removeUploadEntryFields($uploadTriger, getUploadFieldPrefix($uploadTriger), staleIndex);
                    }
                }
            }
            for (var f = 0, fLen = files.length; f<fLen; ++f) {

                // creating reset link
                // #B861 — the id is `<file input id>-<f>-reset-trigger`, the one that
                // `bindUploadResetOrDeleteTrigger` binds. It was derived from the preview container's
                // id by replacing `-preview`, which gives that id only for the default container
                // `<input id>-preview`: with a custom `data-gina-form-upload-preview` id the result was
                // the container's own id, so the container was taken for the reset link (« Reset »
                // written inside it, its classes changed) and no reset control was bound.
                // was: let resetLinkId = $previewContainer.id.replace(/\-preview/, '-'+f+'-reset-trigger');
                let resetLinkId = $uploadTriger.id + '-' + f + '-reset-trigger';
                let resetLinkNeedToBeAdded = false;
                let $resetLink = document.getElementById(resetLinkId);
                let defaultClassNameArr = ['reset','js-upload-reset'];
                let resetLabel = $uploadTriger.getAttribute('data-gina-form-upload-reset-label') || 'Reset';
                if (!$resetLink) {
                    resetLinkNeedToBeAdded      = true;
                    $resetLink                  = document.createElement('A');
                    $resetLink.href             = '#';
                    $resetLink.innerHTML        = resetLabel;
                    $resetLink.className        = defaultClassNameArr.join(' ');
                    $resetLink.id               = resetLinkId;
                } else {
                    if ( /a/i.test($resetLink.tagName) ) {
                        $resetLink.href             = '#';
                    }
                    if ( !$resetLink.innerHTML || $resetLink.innerHTML == '' ) {
                        $resetLink.innerHTML        = resetLabel;
                    }
                    if ( typeof($resetLink.className) == 'undefined' ) {
                        $resetLink.className = "";
                    }
                    let classNameArr = merge($resetLink.className.split(/\s+/g), defaultClassNameArr);
                    $resetLink.className    = classNameArr.join(' ');
                }
                // #A11Y7/U5 — the control gina generates is an anchor, so assistive tech
                // announces it as a link and Space does not activate it. Give it button
                // semantics; the matching Space handler lives with the click binding in
                // `bindUploadResetOrDeleteTrigger`, because a role that PROMISES button
                // behaviour without delivering the key is worse than no role at all.
                // Stamped only on an anchor: a consumer supplying their own <button> under
                // this id already has the right semantics, and overriding an implicit role
                // is a regression. Strict `/^a$/i` here, unlike the loose `/a/i` guarding
                // `href` above (that one also matches TEXTAREA, CANVAS, LABEL…).
                if ( /^a$/i.test($resetLink.tagName) ) {
                    $resetLink.setAttribute('role', 'button');
                    // The accessible name names the file it acts on: these controls stack
                    // one per staged file and are otherwise identical, so a controls list
                    // reads "Reset, Reset, Reset". The visible label stays the PREFIX so
                    // the name still contains it (WCAG 2.5.3 Label in Name), and it reuses
                    // the consumer's own `-reset-label`, so it is translated wherever that
                    // already is.
                    if ( files[f].originalFilename ) {
                        $resetLink.setAttribute('aria-label', resetLabel + ' ' + files[f].originalFilename);
                    }
                }
                $resetLink.style.display    = 'none';

                // image preview
                if ( typeof(files[f].preview) == 'undefined'
                    && uploadProperties.hasPreviewContainer
                    && /^image/.test(files[f].mime)
                    && files[f].location != ''
                ) {
                    let $img    = document.createElement('IMG');
                    $img.src    = files[f].tmpUri;
                    // #A11Y7/U1 — the preview tells the user WHICH file is staged, so it is
                    // informative content, not decoration; without a text alternative assistive
                    // tech falls back to reading the temp URI aloud, once per staged file.
                    // Empty string when the name is missing: a silently ignored image beats
                    // announcing a placeholder.
                    $img.alt    = files[f].originalFilename || '';
                    $img.style.display = 'none';
                    // #B1027 — a file the staging answer did not name is not named « undefined »
                    if ( files[f].originalFilename ) {
                        $img.setAttribute('data-upload-original-filename', files[f].originalFilename);
                    }
                    $img.setAttribute('data-upload-reset-link-id', $resetLink.id);

                    // TODO - Remove this; we don't want it by default, the dev can force it by hand if needed
                    // if (files[f].width) {
                    //     $img.width  = files[f].width;
                    // }
                    // if (files[f].height) {
                    //     $img.height = files[f].height;
                    // }

                    maxWidth = $previewContainer.getAttribute('data-preview-max-width') || null;
                    if ( $img.width && maxWidth && $img.width > maxWidth ) {
                        ratio = $img.width / maxWidth;
                        $img.width = maxWidth;
                        $img.height = $img.height / ratio;
                    } else if (!$img.width && maxWidth ) {
                        $img.width = maxWidth
                    }

                    if ( /ul/i.test(uploadProperties.previewContainer.tagName) ) {
                        $li = document.createElement('LI');
                        $li.className = 'item';
                        $li.appendChild($img);
                        $previewContainer.appendChild($li);
                    } else {
                        $previewContainer.appendChild($img);
                    }
                    fadeIn($img);
                }
                // fill the fields to be saved ;)
                fieldsObjectList = uploadProperties.uploadFields[f];
                var $elIgnored = null;
                for (var key in fieldsObjectList) {
                    // update field value
                    // #B962 — the answer's `name` fills its field like every other key. The fill skipped `name`
                    // whenever its field held a value, so a replacement in an edit form posted the saved
                    // file's name beside the new file's location, and a second staging on the same input
                    // posted the first staged file's name. An answer without `name` leaves the field as it is.
                    // was: key == 'name' && fieldsObjectList[key].value != '' (the condition's first clause)
                    if (
                        !files[f][key]
                        || key == 'preview' && typeof(files[f][key]) == 'undefined'
                        || /(height|width)/i.test(key) && !/^image/.test(files[f].mime)
                    ) {
                        // #B791 — the preview slot is a sub-field MAP, not a flat input (since #B459):
                        // it has no `.tagName`, so the getElementById(.id) removal was a silent no-op
                        // on it, and on an EDIT form the declared [preview][*] inputs kept the REPLACED
                        // file's values and were posted with the new file. Detect the slot by SHAPE (an
                        // element has a tagName; the map does not), NOT by the key name — this keeps the
                        // branch a structural sibling of the flat removal and leaves #B459's name-keyed
                        // source/dist pins untouched. For the map, CLEAR every declared sub-field — the
                        // documented "left empty" contract (file-uploads.md § Persisting the preview);
                        // for a flat input (height/width), keep the original removal.
                        if ( /(preview|height|width)/i.test(key) ) {
                            if ( fieldsObjectList[key] && !fieldsObjectList[key].tagName ) {
                                for (var subFieldToClear in fieldsObjectList[key]) {
                                    if ( fieldsObjectList[key][subFieldToClear]
                                         && typeof(fieldsObjectList[key][subFieldToClear].value) != 'undefined' ) {
                                        fieldsObjectList[key][subFieldToClear].value = '';
                                    }
                                }
                            } else {
                                $elIgnored = document.getElementById(fieldsObjectList[key].id);
                                if ( $elIgnored )
                                    $elIgnored.parentNode.removeChild($elIgnored);
                            }
                        }
                        continue;
                    }
                    //fieldsObjectList[key].value = (/object/i.test(typeof(files[f][key])) ) ? JSON.stringify( files[f][key] ) : files[f][key];
                    // #B459 — the preview slot is a sub-field map, never an input (see the
                    // auto-create loop at bind time): its object is delivered key by key by
                    // the `handle preview` block below, never through `.value`.
                    if ( key != 'preview' ) {
                        fieldsObjectList[key].value = files[f][key];
                    }
                    // update submited $fields ??

                    // handle preview
                    if ( key == 'preview' ) {

                        // #B791 — clear every DECLARED sub-field the response's preview does NOT
                        // carry, so a PARTIAL preview on an edit form cannot leave a replaced file's
                        // stale value behind (the "left empty" contract); the loop below then fills
                        // the ones it does carry.
                        for (var previewKeyToReset in fieldsObjectList[key]) {
                            if ( fieldsObjectList[key][previewKeyToReset]
                                 && typeof(fieldsObjectList[key][previewKeyToReset].value) != 'undefined'
                                 && typeof(files[f][key][previewKeyToReset]) == 'undefined' ) {
                                fieldsObjectList[key][previewKeyToReset].value = '';
                            }
                        }

                        for (var previewKey in files[f][key]) {
                            if ( typeof(files[f][key][previewKey]) != 'undefined' && typeof(fieldsObjectList[key][previewKey]) != 'undefined' ) {
                                fieldsObjectList[key][previewKey].value = files[f][key][previewKey];
                            }

                            // with preview
                            if ( previewKey == 'tmpUri' && uploadProperties.hasPreviewContainer ) {

                                // // creating reset link
                                // let resetLinkId = $previewContainer.id.replace(/\-preview/, '-'+f+'-reset-trigger');
                                // let resetLinkNeedToBeAdded = false;
                                // let $resetLink = document.getElementById(resetLinkId);
                                // let defaultClassNameArr = ['reset','js-upload-reset'];
                                // if (!$resetLink) {
                                //     resetLinkNeedToBeAdded      = true;
                                //     $resetLink                  = document.createElement('A');
                                //     $resetLink.href             = '#';
                                //     $resetLink.innerHTML        = $uploadTriger.getAttribute('data-gina-form-upload-reset-label') || 'Reset';
                                //     $resetLink.className        = defaultClassNameArr.join(' ');
                                //     $resetLink.id               = resetLinkId;
                                // } else {
                                //     if ( /a/i.test($resetLink.tagName) ) {
                                //         $resetLink.href             = '#';
                                //     }
                                //     if ( !$resetLink.innerHTML || $resetLink.innerHTML == '' ) {
                                //         $resetLink.innerHTML        = $uploadTriger.getAttribute('data-gina-form-upload-reset-label') || 'Reset';
                                //     }
                                //     if ( typeof($resetLink.className) == 'undefined' ) {
                                //         $resetLink.className = "";
                                //     }
                                //     let classNameArr = merge($resetLink.className.split(/\s+/g), defaultClassNameArr);
                                //     $resetLink.className    = classNameArr.join(' ');
                                // }
                                // $resetLink.style.display    = 'none';


                                // creating IMG tag
                                let $img = document.createElement('IMG');
                                $img.src = files[f][key].tmpUri;
                                // #A11Y7/U1 — name the file the user actually chose, not the
                                // server-generated preview variant recorded just below: the
                                // generated name is an internal artefact and means nothing to
                                // the person listening. Same empty-string fallback as the
                                // no-preview branch.
                                $img.alt = files[f].originalFilename || '';
                                $img.style.display = 'none';
                                // retrieve img `originalFilename` (not the preview img[key] `originalFilename`)
                                // these 2 metadatas will be used to remove files from the server
                                // #B1027 — a file the staging answer did not name is not named « undefined »
                                if ( files[f].originalFilename ) {
                                    $img.setAttribute('data-upload-original-filename', files[f].originalFilename);
                                }
                                // #B1027 — a preview the staging answer did not name (the guide's `preview` example carries
                                // no `originalFilename`) wrote the text « undefined », which its reset then sent for removal
                                if ( files[f][key].originalFilename ) {
                                    $img.setAttribute('data-upload-preview-original-filename', files[f][key].originalFilename);
                                }
                                // in order to retrieve and remove reset link
                                $img.setAttribute('data-upload-reset-link-id', $resetLink.id);

                                maxWidth = $previewContainer.getAttribute('data-preview-max-width') || null;
                                if ( maxWidth ) {
                                    $img.width = maxWidth
                                }

                                if ( /ul/i.test(uploadProperties.previewContainer.tagName) ) {
                                    $li = document.createElement('LI');
                                    $li.className = 'item';
                                    $li.appendChild($img);
                                    // if (resetLinkNeedToBeAdded)
                                    //     $li.appendChild($resetLink);

                                    $previewContainer.appendChild($li);
                                } else {
                                    $previewContainer.appendChild($img);
                                    // if (resetLinkNeedToBeAdded)
                                    //     $previewContainer.appendChild($resetLink);
                                }
                                fadeIn($img);
                                // // bind reset trigger
                                // bindUploadResetOrDeleteTrigger('reset', $uploadTriger, f);
                                // fadeIn($resetLink);
                            }
                        }
                    }
                } // EO for

                if (uploadProperties.hasPreviewContainer) {
                    if ( /ul/i.test(uploadProperties.previewContainer.tagName) ) {
                        $li = document.createElement('LI');
                        $li.className = 'item';
                        if (resetLinkNeedToBeAdded)
                            $li.appendChild($resetLink);
                        $previewContainer.appendChild($li);
                    } else {
                        if (resetLinkNeedToBeAdded)
                            $previewContainer.appendChild($resetLink);
                    }
                }
                // bind reset trigger
                bindUploadResetOrDeleteTrigger('reset', $uploadTriger, f);
                fadeIn($resetLink);
            } // EO for f
        }
        // #B1058 — the files the input holds changed (taken over, or the pending selection dropped):
        // the gate of a rule on it follows, before a submit that waited for this upload is decided
        if ( $uploadTriger ) {
            resyncStagedUploadGate($uploadTriger);
        }
    }

    /**
     * getUploadFieldPrefix — the prefix of the hidden `<prefix>[i][…]` fields a file input's
     * staged files write into its form: `data-gina-form-upload-prefix`, else the input's name,
     * else `files`. The one rule for building those fields and for removing them.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $input - the file input
     * @returns {string} the field prefix
     *
     * @example
     * getUploadFieldPrefix(document.getElementById('avatar')); // 'avatar'
     */
    var getUploadFieldPrefix = function($input) {
        return $input.getAttribute('data-gina-form-upload-prefix') || $input.name || $input.getAttribute('name') || 'files';
    };

    /**
     * getUploadFileNodes — the file nodes of an upload preview container, in document order.
     *
     * A file node is an element carrying `data-upload-original-filename` (gina writes it on the
     * previews it renders, and a page marks its own node for a file shown without an image with
     * it), or an `<img>` that is a child of the container or of one of its `<li>` children (the
     * `<li>` gina wraps each preview in when the container is a `<ul>`). A node inside a file node
     * belongs to it and is not a file of its own.
     *
     * @inner
     * @private
     * @param {HTMLElement|null} $container - the preview container
     * @returns {Array<HTMLElement>} a static list, safe to walk while its nodes are removed
     *
     * @example
     * getUploadFileNodes(document.getElementById('avatar-preview')); // [ <img>, <a data-upload-original-filename="cv.pdf"> ]
     */
    var getUploadFileNodes = function($container) {
        var fileNodes = [];
        if ( !$container || typeof($container.querySelectorAll) != 'function' ) {
            return fileNodes;
        }
        var $nodes = $container.querySelectorAll('*'), $node = null, $parent = null, isFileNode = false, k = 0;
        for (var n = 0, nLen = $nodes.length; n < nLen; ++n) {
            $node       = $nodes[n];
            $parent     = $node.parentNode;
            isFileNode  = $node.hasAttribute('data-upload-original-filename')
                        || /^img$/i.test($node.tagName)
                            && ( $parent === $container || $parent && /^li$/i.test($parent.tagName) && $parent.parentNode === $container );
            if ( !isFileNode ) {
                continue;
            }
            for (k = 0; k < fileNodes.length; ++k) {
                if ( fileNodes[k].contains($node) ) {
                    break;
                }
            }
            if ( k == fileNodes.length ) {
                fileNodes.push($node);
            }
        }
        return fileNodes;
    };

    /**
     * hasLiveStagedFiles — #B990: whether a file input still shows files it staged. Its entries
     * (`customFiles`) are then the files of its last successful staging — a staged file's entry
     * carries no `deleteLinkId`, a saved file's does — and the reset control of one of them,
     * `<input id>-<index>-reset-trigger`, is on the page. A re-bind leaves such an input's entries
     * as they are rather than reading its preview container as saved files; once the page has
     * replaced the container (a saved file shown after a save), the controls are gone and the
     * container is read again.
     *
     * @inner
     * @private
     * @param {HTMLElement} $uploadTrigger - the file input
     * @returns {boolean} true while a staged file of the input has its reset control on the page
     *
     * @example
     * hasLiveStagedFiles(document.getElementById('avatar')); // true after a staging, false after its reset
     */
    var hasLiveStagedFiles = function($uploadTrigger) {
        var entries = $uploadTrigger.customFiles || [];
        for (var i = 0, len = entries.length; i < len; ++i) {
            if ( entries[i] && !entries[i].deleteLinkId && document.getElementById($uploadTrigger.id + '-' + i + '-reset-trigger') ) {
                return true;
            }
        }
        return false;
    };

    /**
     * getStagedUploadValue — #B1058: the value a rule of a staged file input judges. The input never
     * posts its own value (the browser's placeholder path, #B725), so its rules judge the files it
     * holds: the names of its entries (`customFiles`: the files of its last successful staging, or
     * the saved files an edit form shows) and of a selection still staging (`pendingFiles`), joined
     * with ', ', or '' when it holds none. A selection in flight counts, so the file being sent
     * satisfies `isRequired` while it uploads; a failed staging drops it.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $input - the staged file input
     * @returns {string} the names of the files it holds, or ''
     *
     * @example
     * getStagedUploadValue(document.getElementById('avatar')); // 'me.png' once a file is staged, '' after its reset
     */
    var getStagedUploadValue = function($input) {
        var names = [], lists = [ $input.customFiles, $input.pendingFiles ], list = null;
        for (var l = 0; l < lists.length; ++l) {
            list = lists[l];
            if ( !list ) {
                continue;
            }
            for (var e = 0, eLen = list.length; e < eLen; ++e) {
                if ( list[e] && list[e].name ) {
                    names.push(list[e].name);
                }
            }
        }
        return names.join(', ');
    };

    /**
     * resyncStagedUploadGate — #B1058: re-derives the gate of a staged file input's form (see
     * revalidateSilently) when the files the input holds change: a selection, a staging settle, a
     * reset or a delete. The live check does it for a field the user edits; a file input has none.
     * Only for an input that has a rule, or a form whose rules hold a `_case_` key (a condition's rule can
     * judge the input, #B1095): the cases where the gate can depend on it. Without it a
     * required staged input kept the submit trigger marked not ready after its staging, so a click
     * only re-synced the trigger and sent nothing, and a click made while the file uploaded was lost.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $input - the staged file input
     * @returns {void}
     *
     * @example
     * resyncStagedUploadGate(document.getElementById('avatar')); // the trigger opens once the file is staged
     */
    var resyncStagedUploadGate = function($input) {
        var $form = ( $input && $input.form ) ? $input.form : null;
        var formId = ( $form && typeof($form.getAttribute) == 'function' ) ? $form.getAttribute('id') : null;
        var $formRecord = ( formId && typeof(instance.$forms[formId]) != 'undefined' ) ? instance.$forms[formId] : null;
        // #B1095 — a `_case_` condition's rule can judge the input too: a form whose rules hold one is
        // re-validated, whatever the input's own rules
        if ( $formRecord && $formRecord.rules ) {
            for (var ruleKey in $formRecord.rules) {
                if ( /^_case_/.test(ruleKey) ) {
                    revalidateSilently($formRecord);
                    return;
                }
            }
        }
        if ( !$formRecord || !$formRecord.rules || typeof($formRecord.rules[$input.name]) == 'undefined' ) {
            return;
        }
        revalidateSilently($formRecord);
    };

    /**
     * removeUploadEntryFields — #B858/#B862: removes from a file input's form the controls of one
     * of its files, `<prefix>[index]…` (except those marked `data-gina-form-upload-is-locked`), on a
     * reset, a delete, or a staged selection with fewer files than the input held (#B1057), and
     * keeps them on the input so that the next selection puts them back
     * (see restoreRemovedUploadFields): a page's declared fields — `[preview][*]` sub-fields, a
     * caption — are part of the form, not of the file.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $uploadTrigger - the file input
     * @param {string} fieldPrefix - see getUploadFieldPrefix
     * @param {number} index - the file's index in the input's selection
     * @returns {number} the count of removed controls
     *
     * @example
     * removeUploadEntryFields($input, 'avatar', 0); // 10 — avatar[0][name] … avatar[0][mime]
     */
    var removeUploadEntryFields = function($uploadTrigger, fieldPrefix, index) {
        var $form = $uploadTrigger.form || null;
        if ( !$form ) {
            return 0;
        }
        var re          = new RegExp('^'+ (fieldPrefix +'['+ index +']').replace(/[.*+?^${}()|[\]\\\-]/g, '\\$&'))
            , removed   = 0
            , $field    = null
            , isLocked  = null
        ;
        if ( !$uploadTrigger.removedUploadFields ) {
            $uploadTrigger.removedUploadFields = {};
        }
        for (var d = 0, dLen = $form.length; d < dLen; d++) {
            $field = $form[d];
            // data-gina-form-upload-is-locked
            // this exception prevent `tagged datas` to be deleted on image delete
            isLocked = ( $field.dataset ) ? $field.dataset.ginaFormUploadIsLocked || false : false;
            if ( re.test($field.name) && !/true/i.test(isLocked) ) {
                if ( !$uploadTrigger.removedUploadFields[index] ) {
                    $uploadTrigger.removedUploadFields[index] = [];
                }
                $uploadTrigger.removedUploadFields[index].push({ $field: $field, $parent: $field.parentNode, $next: $field.nextSibling });
                if ( /^hidden$/i.test($field.type) ) {
                    $field.value = '';
                }
                $field.remove();
                removed++;
                dLen--;
                d--;
            }
        }
        return removed;
    };

    /**
     * restoreRemovedUploadFields — #B858: puts back into a file input's form the controls of file
     * `index` that a reset or a delete removed (see removeUploadEntryFields), where they were and
     * in their order, a hidden one emptied. A control the page has meanwhile put back under the
     * same name is kept instead.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $el - the file input
     * @param {number} index - the file's index in the new selection
     * @returns {number} the count of restored controls
     *
     * @example
     * restoreRemovedUploadFields($input, 0); // 4 — the declared avatar[0][preview][…] inputs
     */
    var restoreRemovedUploadFields = function($el, index) {
        var stash = ( $el.removedUploadFields ) ? $el.removedUploadFields[index] : null;
        if ( !stash || !$el.form ) {
            return 0;
        }
        delete $el.removedUploadFields[index];
        var $form = $el.form, restored = 0, entry = null, isTaken = false;
        // last removed first: each control then goes back before a sibling already in place
        for (var s = stash.length - 1; s >= 0; --s) {
            entry   = stash[s];
            isTaken = false;
            for (var c = 0, cLen = $form.length; c < cLen; ++c) {
                if ( $form[c].name == entry.$field.name ) {
                    isTaken = true;
                    break;
                }
            }
            if ( isTaken ) {
                continue;
            }
            if ( /^hidden$/i.test(entry.$field.type) ) {
                entry.$field.value = '';
            }
            if ( entry.$parent && entry.$parent.isConnected ) {
                entry.$parent.insertBefore(entry.$field, ( entry.$next && entry.$next.parentNode === entry.$parent ) ? entry.$next : null);
            } else {
                $form.appendChild(entry.$field);
            }
            restored++;
        }
        return restored;
    };

    /**
     * buildUploadHiddenFields — #B858: the hidden `<prefix>[i][…]` fields of a file input's
     * selection, in its form, by file index: the inputs the form holds are reused (declared by the
     * page, or written by an earlier selection), the ones a reset removed come back, and the
     * missing mandatory ones are created, empty, for the staging answer to fill. Run for EVERY
     * staging that succeeds, by `onUpload` (#B960): run at the selection, it left the fields a
     * failed staging had created in the form, empty, for the save to post, and a reset made while
     * the staging was on the wire took them out before the answer filled them. Building them only
     * with the input's virtual upload form (before #B858) left a selection made after a reset with
     * no field in the form, and one with more files than the first with none for its new files.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $el - the file input
     * @param {string} fieldPrefix - see getUploadFieldPrefix
     * @param {number} filesLength - the count of files the staging answer names
     * @param {Array<string>} mandatoryFields - the metadata keys every file gets an input for
     * @param {boolean} bindResetTriggers - binds each file's reset trigger when it is already in
     *   the page (`onUpload` passes false: it binds the reset links it renders, and the selection
     *   that creates the virtual upload form binds the ones the page declares)
     * @returns {Array<object>} by file index, the field map the staging answer fills
     *
     * @example
     * buildUploadHiddenFields($input, 'avatar', 1, mandatoryFields, true)[0].location; // <input name="avatar[0][location]">
     */
    var buildUploadHiddenFields = function($el, fieldPrefix, filesLength, mandatoryFields, bindResetTriggers) {
        var hiddenFields        = []
            , formInputsFields  = $el.form.getElementsByTagName('INPUT')
            , fieldType         = null
            , hiddenField       = null
            , _userName         = null
            , _name             = null
            , _nameRe           = null
            , subPrefix         = null
            , $newVirtualField  = null
        ;
        for (var _f = 0, _fLen = filesLength; _f < _fLen; ++_f) { // for each file
            // binding upload reset trigger
            if ( bindResetTriggers ) {
                bindUploadResetOrDeleteTrigger('reset', $el, _f);
            }
            hiddenFields[_f] = null;
            // the fields a reset or a delete took out of the form come back for this file
            restoreRemovedUploadFields($el, _f);
            subPrefix = fieldPrefix + '['+ _f +']';
            _nameRe = new RegExp('^'+subPrefix.replace(/\[/g, '\\[').replace(/\]/g, '\\]'));
            // collecting existing DOM fields
            for (var h = 0, hLen = formInputsFields.length; h < hLen; ++h) {
                fieldType   = formInputsFields[h].getAttribute('type');
                hiddenField = null;
                _name       = null, _userName = null;
                // #B731 — read once from the file input, above
                // was: errorField= formInputsFields[h].getAttribute('data-gina-form-upload-error') || fieldId + '-error' || null;

                if (fieldType && /hidden/i.test(fieldType) ) {
                    hiddenField = formInputsFields[h];

                    _name       = ( /\[\w+\]$/i.test(hiddenField.name) )
                                ? hiddenField.name.match(/\[\w+\]$/)[0].replace(/\[|\]/g, '')
                                : hiddenField.name;
                    _userName   = ( /\[\w+\]$/i.test(hiddenField.name) )
                                ? hiddenField.name.match(/\[\w+\]$/)[0].replace(/\[|\]/g, '')
                                : hiddenField.name;

                    // mandatory informations
                    if (
                        hiddenField
                        && typeof(_name) != 'undefiend'
                        && mandatoryFields.indexOf( _name ) > -1
                        && _nameRe.test( hiddenField.name )
                    ) {

                        if (!hiddenFields[_f] )
                            hiddenFields[_f] = {};

                        if ( /\[preview\]/i.test(hiddenField.name) ) {
                            if ( typeof(hiddenFields[_f].preview) == 'undefined' )
                                hiddenFields[_f].preview = {};

                            hiddenFields[_f].preview[_name] = hiddenField;
                        } else {
                            hiddenFields[_f][_name] = hiddenField;
                        }
                    } else if (
                        hiddenField
                        && typeof(_name) != 'undefiend'
                        && mandatoryFields.indexOf( _name ) < 0
                        && _nameRe.test( hiddenField.name )
                    ) { // defined by user
                        if (!hiddenFields[_f] )
                            hiddenFields[_f] = {};

                        if ( /\[preview\]/i.test(hiddenField.name) ) {
                            if ( typeof(hiddenFields[_f].preview) == 'undefined' )
                                hiddenFields[_f].preview = {};

                            hiddenFields[_f].preview[_userName] = hiddenField;
                        } else {
                            hiddenFields[_f][_userName] = hiddenField;
                        }
                    }
                }
            }

            // completing by adding non-declared mandatoring fields in the DOM: all but preview
            for (var m = 0, mLen = mandatoryFields.length; m < mLen; ++m) {
                // optional, must be set by user
                // needs recheck
                if (!hiddenFields[_f] )
                    hiddenFields[_f] = {};

                if ( typeof(hiddenFields[_f][ mandatoryFields[m] ]) == 'undefined' ) {
                    // #B459 — `preview` is the one slot that is never a flat input:
                    // its value is an OBJECT (`{location, uri, tmpUri, width, height}`),
                    // which an input's `.value` can only hold as "[object Object]".
                    // A form that declares no `[preview][...]` sub-fields gets an
                    // EMPTY sub-field map instead, so the fill loop still visits the
                    // key (the nested thumbnail is rendered from there) and posts
                    // nothing for it — the documented field set. Declaring the
                    // sub-fields stays the opt-in for persisting the preview.
                    if ( mandatoryFields[m] == 'preview' ) {
                        hiddenFields[_f].preview = {};
                        continue;
                    }

                    _name = fieldPrefix +'['+ _f +']['+ mandatoryFields[m] +']';
                    // create input & add it to the form
                    $newVirtualField = document.createElement('input');
                    $newVirtualField.type = 'hidden';
                    $newVirtualField.id = 'input.' + uuid();
                    $newVirtualField.name = _name;
                    $newVirtualField.value = '';

                    $el.form.appendChild($newVirtualField);
                    hiddenFields[_f][ mandatoryFields[m] ] = $el.form[$el.form.length-1];// last added
                }

            }

        } // EO for files
        return hiddenFields;
    };

    /**
     * dropEmptyUploadPreviewItem — removes the `<li>` a reset or a delete left empty in a `<ul>`
     * preview container (gina wraps each preview, and each reset link it renders, in one).
     *
     * @inner
     * @private
     * @param {HTMLElement|null} $item - the parent of the node just removed
     * @param {HTMLElement|null} $container - the preview container
     * @returns {void}
     */
    var dropEmptyUploadPreviewItem = function($item, $container) {
        if (
            $item
            && $container
            && $item !== $container
            && $item.parentNode === $container
            && /^li$/i.test($item.tagName)
            && !$item.children.length
        ) {
            $item.remove();
        }
    };

    /**
     * restoreUploadAffordance
     *
     * Restores the upload input's add-affordance visibility once files were
     * removed: removes the optional `data-gina-form-upload-hidden-class` class
     * from the input and its parent (a class-hidden affordance could otherwise
     * never come back), then falls back to the historical inline-display
     * restore (parent first when the parent was inline-hidden, else the input).
     *
     * @inner
     * @private
     * @param {object} $uploadTrigger - HTMLInputElement (file input)
     * @param {string|null} hiddenClass - class name to remove, or null
     * @returns {void}
     */
    var restoreUploadAffordance = function($uploadTrigger, hiddenClass) {
        if (hiddenClass) {
            try {
                $uploadTrigger.classList.remove(hiddenClass);
                if ($uploadTrigger.parentElement) {
                    $uploadTrigger.parentElement.classList.remove(hiddenClass);
                }
            } catch (restoreErr) {}
        }
        if ( /none/i.test(window.getComputedStyle($uploadTrigger).display) ) {
            // eg.: visibility could be delegated to a parent element such as label or a div
            if ( /none/i.test($uploadTrigger.parentElement.style.display) ) {
                $uploadTrigger.parentElement.style.display = 'block';
            } else {
                $uploadTrigger.style.display = 'block';
            }
        }
    }

    /**
     * onUploadResetOrDelete
     *
     * Removes the input's file(s): the staged ones (`reset`: its selection) or the stored ones
     * (`delete`: the entries the bind-time scan recorded). Each file is reached by its index — its
     * reset or delete link, its preview node(s) (see getUploadFileNodes) and its hidden
     * `<prefix>[index]…` fields (see removeUploadEntryFields) — and not by walking the preview's
     * `<img>` children, so a file shown without an image is removed too (#B859). The server is
     * notified first, in ONE request naming every removed file (the removal XHR is sent BEFORE any
     * DOM removal), then the link, the preview node(s) and the fields go, the upload input's
     * add-affordance comes back (see restoreUploadAffordance) and, when defined, the
     * `data-gina-form-upload-on-reset` / `data-gina-form-upload-on-delete` callback — a bare
     * identifier registered on `window` — runs once per action with `{ $upload, bindingType, files }`.
     *
     * @param {object} $uploadTrigger - the file input
     * @param {string} bindingType - `reset` or `delete`
     * @returns {void}
     */
    var onUploadResetOrDelete = function($uploadTrigger, bindingType) {
        console.debug(bindingType + ' input files');
        var isOnResetMode       = ( /reset/i.test(bindingType) ) ? true : false
            // #B861 — the container the input names, resolved as a selection resolves it. It was
            // always `<input id>-preview`, so with a custom `data-gina-form-upload-preview` id it was
            // null, and reading its children threw.
            // was: , uploadPreviewId   = $uploadTrigger.id +'-preview'
            , uploadPreviewId   = $uploadTrigger.getAttribute('data-gina-form-upload-preview') || $uploadTrigger.id +'-preview'
            , $uploadPreview    = document.getElementById(uploadPreviewId);

        var childNodeFile           = null
            , childNodeFilePreview  = null
            // #B859 — a static snapshot of the container's FILE nodes (see getUploadFileNodes): the
            // <img> a `<ul>` container wraps in an <li> counts, and so does the node a page marks for
            // a file shown without an image. It held the container's direct <img> children only, so
            // the reset of a `<ul>` container removed nothing.
            , childNodes            = getUploadFileNodes($uploadPreview)
            , $resetLink            = null
            , files                 = $uploadTrigger.customFiles || []
            , stagedFiles           = $uploadTrigger.stagedFiles || []
            , fieldPrefix           = getUploadFieldPrefix($uploadTrigger)
            , entries               = []
            , remainingFiles        = []
            , filesToBeRemoved      = []
            , onRemoveCbName        = $uploadTrigger.getAttribute('data-gina-form-upload-on-' + bindingType)
            , uploadHiddenClass     = $uploadTrigger.getAttribute('data-gina-form-upload-hidden-class')
            , removedCount          = 0
        ;

        // #B859 — the pass walks the input's FILES, by index (its selection when resetting, the
        // stored entries when deleting), not the preview's <img> children: a file shown without an
        // image has no <img>, so its fields and its staged copy were left behind.
        // #B860 — every file of the input goes, each under its own index, in one pass: the
        // per-<img> pass re-read the index after each removal and kept the next file's fields, and
        // on a multi-file reset it threw when it set the input's value to the files still listed.
        for (let f = 0, fLen = files.length; f < fLen; f++) {
            // a staged file is reset, not deleted: a delete link left on the page belongs to the
            // stored file the selection replaced
            if ( !isOnResetMode && !files[f].deleteLinkId ) {
                remainingFiles.push(files[f]);
                continue;
            }
            let entry = { index: f, $link: null, nodes: [], names: [] };
            if (isOnResetMode) {
                let linkId = $uploadTrigger.id +'-'+ f +'-reset-trigger';
                entry.$link = document.getElementById(linkId);
                for (let n = 0, nLen = childNodes.length; n < nLen; n++) {
                    if ( childNodes[n].getAttribute('data-upload-reset-link-id') == linkId ) {
                        entry.nodes.push(childNodes[n]);
                    }
                }
                // the names the staging answer gave — the ones its <img> preview carries
                childNodeFile           = ( stagedFiles[f] && stagedFiles[f].originalFilename )
                                        ? stagedFiles[f].originalFilename
                                        : ( entry.nodes.length && entry.nodes[0].getAttribute('data-upload-original-filename') ) ? entry.nodes[0].getAttribute('data-upload-original-filename') : files[f].name;
                childNodeFilePreview    = ( stagedFiles[f] && stagedFiles[f].preview && stagedFiles[f].preview.originalFilename )
                                        ? stagedFiles[f].preview.originalFilename
                                        : ( entry.nodes.length ) ? entry.nodes[0].getAttribute('data-upload-preview-original-filename') : null;
            } else {
                entry.$link = document.getElementById( files[f].deleteLinkId );
                if ( childNodes[f] ) {
                    entry.nodes.push(childNodes[f]);
                }
                childNodeFile           = files[f].name;
                childNodeFilePreview    = null;
            }
            if (childNodeFile) {
                entry.names.push(childNodeFile);
                filesToBeRemoved.push(childNodeFile);
            }
            if (childNodeFilePreview) {
                entry.names.push(childNodeFilePreview);
                filesToBeRemoved.push(childNodeFilePreview);
            }
            entries.push(entry);
        } // EO for

        if ( entries.length > 0 ) {
            // remove file from the server - filesToBeRemoved
            let url = $uploadTrigger.getAttribute('data-gina-form-upload-'+ bindingType +'-action');
            if ( !url || typeof(url) == 'undefined' || url == '' || /404/.test(url) ) {
                throw new Error('input file `'+ $uploadTrigger.id +'` error: `data-gina-form-upload-'+bindingType+'-action` is required. You need to provide a valide url.');
            }
            let method = $uploadTrigger.getAttribute('data-gina-form-upload-'+ bindingType +'-method');
            if ( !method || typeof(method) == 'undefined' || method == '') {
                if (isOnResetMode) {
                    method = 'POST';
                } else {
                    method = (filesToBeRemoved.length > 1) ? 'POST': 'DELETE';
                    console.warn('`data-gina-form-upload-'+ bindingType +'-method` was not defined. Switching to `'+ method +'` by default.');
                }
            } else {
                method = method.toUpperCase();
            }
            let isSynchrone = $uploadTrigger.getAttribute('data-gina-form-upload-'+ bindingType +'-is-synchrone');
            if ( /null/i.test(isSynchrone) || typeof(method) == 'undefined' || method == '' ) {
                isSynchrone = true;
            }

            let xhrOptions = {
                url: url,
                method: method,
                isSynchrone: isSynchrone,
                headers : {
                    // #FORMCT — the body sent below is JSON (JSON.stringify({ files })).
                    // Send application/json — NOT the urlencoded default — or the server
                    // url-decodes the JSON body ('+' -> space, decodeURIComponent) and
                    // corrupts '+'/'%' in removed-file keys.
                    'Content-Type': 'application/json; charset=UTF-8',
                    // cross domain is enabled by default, but you need to setup `Access-Control-Allow-Origin`
                    'X-Requested-With': 'XMLHttpRequest' // in case of cross domain origin
                }
            };
            // #CSRF2 follow-up — inject X-Gina-CSRF-Token on mutating methods (file remove → DELETE/POST)
            if ( isMutatingMethod(method) ) {
                let csrfToken = readCsrfCookie();
                if (csrfToken) {
                    xhrOptions.headers['X-Gina-CSRF-Token'] = csrfToken;
                }
            }
            let xhr = setupXhr(xhrOptions);
            //handleXhr(xhr);
            if ( /GET|DELETE/i.test(method) ) {
                xhr.send();
            } else {
                xhr.send(JSON.stringify({ files: filesToBeRemoved }));
            }

            // when there is no more files to preview, restore input file visibility
            // display upload input
            restoreUploadAffordance($uploadTrigger, uploadHiddenClass);

            for (let e = 0, eLen = entries.length; e < eLen; e++) {
                $resetLink      = entries[e].$link;
                childNodeFile   = entries[e].names[0] || null;

                // update form files for validation & submit/send: the file's fields leave the form,
                // kept on the input for the next selection (#B858). They are `<prefix>[index]…`, the
                // prefix they were built with (#B862: it was the input's name, so with a custom
                // `data-gina-form-upload-prefix` they stayed while the server was told to drop the file).
                removeUploadEntryFields($uploadTrigger, fieldPrefix, entries[e].index);

                if ( $resetLink ) {
                    // #A11Y7/U5 — the control about to be removed is the one the user
                    // just activated, so it holds focus; removing a focused element
                    // drops focus to <body> and the user loses their place with no
                    // signal. Move focus first, onto the file input that owns the
                    // staged files — which `restoreUploadAffordance` just made visible
                    // again. Guarded on it actually holding focus, so a programmatic
                    // reset never yanks focus away from wherever the user really is.
                    if ( document.activeElement === $resetLink || $resetLink.contains(document.activeElement) ) {
                        if ( typeof($uploadTrigger.focus) == 'function' ) {
                            $uploadTrigger.focus();
                        }
                        // #A11Y5's lesson, applied: `typeof focus == 'function'` is true
                        // for EVERY HTMLElement, and focus() is a silent no-op on one
                        // that cannot take focus (hidden, disabled, detached) — so
                        // confirm the move instead of assuming it. Signal-only: there is
                        // no better fallback than the document, and failing loudly here
                        // would break a removal that otherwise succeeded.
                        if ( document.activeElement !== $uploadTrigger ) {
                            console.debug('[FormValidator][upload]['+ ($uploadTrigger.id || '?') +'] '+ bindingType +': could not move focus to the file input before removing the '+ bindingType +' control; focus falls back to the document.');
                        }
                    }
                }
                // Announce the removal. `aria-live="polite"` queues rather than
                // interrupts, so this lands after the focus move above has been
                // announced instead of racing it. Function replacer, not a string:
                // a file name may contain `$`, and a string replacement would expand
                // `$&` / `$1` patterns inside it.
                if ( $uploadTrigger.form && childNodeFile ) {
                    announceA11yStatus(
                        $uploadTrigger.form,
                        a11yLabel('fileRemoved').replace('%s', function () { return childNodeFile; })
                    );
                }

                // remove link & preview node(s) - must be done last
                // (the reset/delete link's own click listener dies with the node)
                if ( $resetLink ) {
                    let $linkItem = $resetLink.parentNode;
                    $resetLink.remove();
                    dropEmptyUploadPreviewItem($linkItem, $uploadPreview);
                }
                for (let i = 0, iLen = entries[e].nodes.length; i < iLen; i++) {
                    let $nodeItem = entries[e].nodes[i].parentNode;
                    entries[e].nodes[i].remove();
                    dropEmptyUploadPreviewItem($nodeItem, $uploadPreview);
                }
                removedCount++;
            } // EO for

            // Since `$uploadTrigger.files` isFrozen & isSealed
            $uploadTrigger.customFiles  = remainingFiles;
            if (isOnResetMode) {
                // every staged file is gone; a file input's value can only be emptied
                // was: $uploadTrigger.value = files.join(', C:\\fakepath\\');
                $uploadTrigger.value        = '';
                $uploadTrigger.stagedFiles  = [];
            }
            // #B1058 — the removed files no longer count for a rule of the input: the gate follows
            resyncStagedUploadGate($uploadTrigger);
            //update toolbar
            if (gina && envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                try {
                    // update toolbar
                    window.ginaToolbar.update('data-xhr', {files: remainingFiles});
                } catch (err) {
                    throw err
                }
            }
        }

        // #B150 — the input held no file to remove while its preview container shows file nodes,
        // so NOTHING was removed: the tmp-delete XHR, the #R8 indicator strip, and the removal
        // callback below are all skipped, silently, leaving any staged tmp files on the server.
        // That is expected when there was nothing to remove (an empty preview set), but a
        // NON-EMPTY preview set with no file to remove is a state desync (e.g. a runtime-injected
        // bind that recorded no file) — signal it so the otherwise-invisible skip is diagnosable.
        // Signal-only: the `removedCount>0` gates STAY (no removal => no removal callback, #B94).
        if (removedCount === 0 && childNodes.length > 0) {
            console.warn('[FormValidator][upload]['+ ($uploadTrigger.id || '?') +'] '+ bindingType +': '+ childNodes.length +' preview(s) present but none matched the staged input files — nothing removed, cleanup skipped. The input holds no file to '+ bindingType +'.');
        }

        // #R8 — at least one staged file the indicator reported is gone:
        // strip the upload-progress indicator entirely
        if (removedCount > 0) {
            updateUploadProgressIndicator(
                $uploadTrigger.getAttribute('data-gina-form-upload-progress') || ( ($uploadTrigger.id) ? $uploadTrigger.id + '-progress' : null ),
                'reset'
            );
            // #R8 slice 2 — dropzone back to idle (explicit attr only)
            updateUploadDropzoneState($uploadTrigger.getAttribute('data-gina-form-upload-dropzone') || null, 'idle');
        }

        // removal-path callback: dispatched ONCE per reset/delete action,
        // AFTER the removal XHR(s) went out and the preview DOM was cleaned
        // up. Same convention as `data-gina-form-upload-on-success`: a bare
        // identifier registered on `window` (function-call shapes unsupported).
        if (removedCount > 0 && onRemoveCbName) {
            if ( /\((.*)\)/.test(onRemoveCbName) ) {
                try { console.warn('[FormValidator][upload] function-call shape not supported on `data-gina-form-upload-on-'+ bindingType +'` — use a bare identifier and register the handler on window: '+ onRemoveCbName); } catch (warnErr) {}
            } else if ( typeof(window[onRemoveCbName]) === 'function' ) {
                try {
                    window[onRemoveCbName]({ $upload: $uploadTrigger, bindingType: bindingType, files: filesToBeRemoved });
                } catch (cbErr) {
                    console.error('[FormValidator][upload] `data-gina-form-upload-on-'+ bindingType +'` callback (`'+ onRemoveCbName +'`) threw: ', cbErr);
                }
            } else {
                console.warn('[FormValidator][upload] `data-gina-form-upload-on-'+ bindingType +'` callback `'+ onRemoveCbName +'` was not found on `window`.');
            }
        }
    }

    // #B148 (2026-07-22) — `ab2str` is RETIRED. Its only consumer was the
    // staged-upload body assembly in `processFiles()`, which converted each
    // file's ArrayBuffer to a per-byte JS string so the multipart body could
    // be string-concatenated and sent as a DOMString. A DOMString is UTF-8
    // encoded on the wire, so every file byte >= 0x80 became a 2-byte
    // sequence and binary uploads were stored inflated/corrupted server-side.
    // `processFiles()` now assembles a `Blob` (raw bytes, transmitted
    // verbatim) and needs no buffer-to-string conversion at all.
    // was:
    // /**
    //  * Convert <Uint8Array|Uint16Array|Uint32Array> to <String>
    //  * @param {array} buffer
    //  * @param {number} [byteLength] e.g.: 8, 16 or 32
    //  *
    //  * @returns {string} stringBufffer
    //  */
    // var ab2str = function(event, buf, byteLength) {
    //
    //     var str = '';
    //     var ab = null;
    //
    //     if ( typeof(byteLength) == 'undefined' ) {
    //         var byteLength = 8;
    //     }
    //
    //
    //     var bits = (byteLength / 8)
    //
    //
    //     switch (byteLength) {
    //         case 8:
    //             ab = new Uint8Array(buf);
    //             break;
    //         case 16:
    //             ab = new Uint16Array(buf);
    //             break;
    //
    //         case 32:
    //             ab = new Uint32Array(buf);
    //             break;
    //
    //         default:
    //             ab = new Uint8Array(buf);
    //             break;
    //
    //     }
    //
    //     var abLen = ab.length;
    //     var CHUNK_SIZE = Math.pow(2, 8) + bits;
    //     var offset = 0, len = null, subab = null;
    //
    //     for (; offset < abLen; offset += CHUNK_SIZE) {
    //         len = Math.min(CHUNK_SIZE, abLen - offset);
    //         subab = ab.subarray(offset, offset + len);
    //         str += String.fromCharCode.apply(null, subab);
    //     }
    //
    //     return str;
    // }


    /**
     * buildMultipartFieldParts
     *
     * #B92-adjacent — serializes a FormData's NON-file entries into standard
     * multipart text parts so they ride the hand-assembled upload body
     * (`processFiles()` builds file parts only; before this helper every
     * non-file field was silently dropped whenever the FormData carried a
     * File). Part names keep the caller's ORIGINAL bracket notation
     * (`item[0][id]`) — the server nests them on capture, so the fields arrive
     * shaped exactly as on the JSON (fileless) path. Values are appended
     * verbatim; FormData guarantees non-file values are strings (a Blob append
     * becomes a File).
     *
     * @param {FormData} data - the form data being sent
     * @param {string} boundary - the multipart boundary (as used by processFiles)
     *
     * @returns {string} zero or more `--<boundary>` text parts; '' when the
     *  FormData carries no non-file entry
     */
    var buildMultipartFieldParts = function(data, boundary) {
        var parts = '';
        for (var [fieldKey, fieldValue] of data.entries()) {
            if (fieldValue instanceof File) {
                continue;
            }
            // RFC 7578 §5.1.1 name escaping (the browser convention): percent-encode
            // CR / LF / double-quote; anything else — bracket notation included — is
            // legal inside the quoted-string as-is.
            var safeName = String(fieldKey).replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
            parts += '--' + boundary + '\r\n'
                + 'Content-Disposition: form-data; name="' + safeName + '"\r\n'
                + '\r\n'
                + fieldValue + '\r\n';
        }
        return parts;
    };

    /**
     * processFiles
     *
     * Assembles the staged-upload multipart body and hands it to `onComplete`
     * as a `Blob` (#B148). The multipart FRAMING is byte-identical to the
     * historical hand-assembled string body — same `--<boundary>` delimiters,
     * same `Content-Disposition: form-data; name=".."; group=".."; filename=".."`
     * parameter set (the upload-group tag keeps its documented wire vehicle,
     * parsed server-side from the disposition params), same per-part
     * `Content-Type` / `Content-Length` headers — but the file BYTES now ride
     * as raw `File` (Blob) parts instead of a per-byte JS string.
     *
     * Why (#B148): the historical flow read each file with a `FileReader`,
     * converted the buffer to a JS string (one char per byte) and
     * string-concatenated the whole body, which `XMLHttpRequest.send()` then
     * transmitted as a DOMString — and a DOMString is UTF-8-encoded on the
     * wire, so every file byte >= 0x80 inflated to a 2-byte sequence: any real
     * binary upload (image / PDF / archive) was stored inflated + corrupted
     * server-side (measured x1.49 on a cycling-byte fixture). A `Blob` body is
     * transmitted verbatim, and an explicitly-set `Content-Type` request
     * header survives `xhr.send(Blob)`, so the server sees the exact same
     * wire contract with faithful bytes. String segments inside the Blob (the
     * part headers + any field parts) are UTF-8-encoded by the Blob itself —
     * byte-identical to the DOMString era for those segments, which is what
     * the server-side disposition-parameter decode expects.
     *
     * Disposition-parameter values (`name`, `group`, `filename`) are
     * percent-encoded for CR / LF / double-quote per the RFC 7578 §5.1.1
     * convention — the same escaping `buildMultipartFieldParts` applies to
     * field names (an unescaped double-quote previously produced a malformed
     * part). The per-part `Content-Length` now reports the file's true byte
     * size (`File.size`; numerically identical to the historical char count).
     *
     * The signature and the `onComplete(err, body, done)` contract are
     * unchanged (`body` is now a `Blob` instead of a string, and the send call
     * site passes it to `xhr.send()` opaquely either way). The `FileReader`
     * stage is retired along with `ab2str` (their only consumer was this
     * body), so the assembly is synchronous and `onComplete` fires in the
     * same tick — `xhr` is already open by then (opened in `setupXhr()`
     * before the send flow reaches this call).
     *
     * @param {array} binaries - staged-file records `{ key, group, file, bin }` (one per selected `File`)
     * @param {string} boundary - multipart boundary token (as declared in the `Content-Type` request header)
     * @param {string|Blob} data - body accumulator; the field parts built by `buildMultipartFieldParts()` ride here (`''` when the payload carries no non-file entry)
     * @param {number} f - index of the first file to process (the send call site passes `0`)
     * @param {function} onComplete - completion callback
     * @param {Error|false} onComplete.err - assembly error, `false` on success
     * @param {Blob|null} onComplete.body - the assembled multipart body
     * @param {boolean} onComplete.done - `true` when the body is final
     *
     * @returns {void}
     */
    var processFiles = function(binaries, boundary, data, f, onComplete) {
        // #B148 (2026-07-22) — build the body as a Blob of
        // [ field parts (string), per-file header (string), File, CRLF, ..., closer ]
        // so file bytes reach the wire VERBATIM. The historical implementation
        // (kept below for the record) sent the body as a DOMString, which
        // UTF-8-inflated every file byte >= 0x80 — binary uploads corrupted.
        var escapeDispositionParam = function(value) {
            // RFC 7578 §5.1.1 percent-escaping (the browser convention) — the
            // same treatment `buildMultipartFieldParts` applies to field names.
            return String(value).replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
        };
        var parts = [];
        if (data) {
            // non-file field parts (string) — UTF-8-encoded by the Blob,
            // byte-identical to the historical DOMString encoding of the same
            // segments
            parts.push(data);
        }
        try {
            for (var i = f; i < binaries.length; i++) {
                // MIME fallback — `File.type` is read-only, so resolve the
                // effective type instead of assigning it (the historical
                // assignment onto the File object was a silent no-op).
                var partType = binaries[i].file.type || 'application/octet-stream';

                // Start a new part in our body's request
                parts.push(
                    "--" + boundary + "\r\n"
                    // Describe it as form data
                    + 'Content-Disposition: form-data; '
                    // Define the name of the form data
                    + 'name="' + escapeDispositionParam(binaries[i].key) + '"; '
                    // Define the upload group
                    + 'group="' + escapeDispositionParam(binaries[i].group) + '"; '
                    // Provide the real name of the file
                    + 'filename="' + escapeDispositionParam(binaries[i].file.name) + '"\r\n'
                    // And the MIME type of the file
                    + 'Content-Type: ' + partType + '\r\n'
                    // File length (true byte count)
                    + 'Content-Length: ' + binaries[i].file.size + '\r\n'
                    // There's a blank line between the metadata and the data
                    + '\r\n'
                );

                // The file's raw bytes — a File IS a Blob: the browser reads it
                // lazily at transmit time, so no whole-file string or buffer is
                // ever materialized in JS.
                parts.push(binaries[i].file);
                parts.push('\r\n');
            }
        } catch (err) {
            return onComplete(err, null, true);
        }

        // Once we are done, "close" the body's request
        parts.push("--" + boundary + "--");

        return onComplete(false, new Blob(parts), true);
    }
    // was (#B148 — the historical string-assembly implementation, retired):
    // var processFiles = function(binaries, boundary, data, f, onComplete) {
    //
    //     var reader = new FileReader();
    //
    //     reader.addEventListener('load', function onReaderLoaded(e) {
    //
    //         e.preventDefault();
    //
    //         try {
    //
    //             var bin = ab2str(e, this.result);
    //             ;
    //             binaries[this.index].bin += bin;
    //
    //             if (!binaries[this.index].file.type) {
    //                 binaries[this.index].file.type = 'application/octet-stream'
    //             }
    //
    //         } catch (err) {
    //             return onComplete(err, null, true);
    //         }
    //
    //         // Start a new part in our body's request
    //         data += "--" + boundary + "\r\n";
    //
    //         // Describe it as form data
    //         data += 'Content-Disposition: form-data; '
    //             // Define the name of the form data
    //             + 'name="' + binaries[this.index].key + '"; '
    //             // Define the upload group
    //             + 'group="' + binaries[this.index].group + '"; '
    //             // Provide the real name of the file
    //             + 'filename="' + binaries[this.index].file.name + '"\r\n'
    //             // And the MIME type of the file
    //             + 'Content-Type: ' + binaries[this.index].file.type + '\r\n'
    //             // File length
    //             + 'Content-Length: ' + binaries[this.index].bin.length + '\r\n'
    //             // There's a blank line between the metadata and the data
    //             + '\r\n';
    //
    //         // Append the binary data to our body's request
    //         data += binaries[this.index].bin + '\r\n';
    //
    //         ++this.index;
    //         // is last file ?
    //         if (this.index == binaries.length) {
    //             // Once we are done, "close" the body's request
    //             data += "--" + boundary + "--";
    //
    //             onComplete(false, data, true);
    //
    //         } else { // process next file
    //             processFiles(binaries, boundary, data, this.index, onComplete)
    //         }
    //     }, false);
    //
    //     reader.index = f;
    //     binaries[f].bin = '';
    //
    //     reader.readAsArrayBuffer(binaries[f].file);
    // }


    var listenToXhrEvents = function($form) {

        //data-gina-form-event-on-submit-success
        var htmlSuccesEventCallback =  $form.target.getAttribute('data-gina-form-event-on-submit-success') || null;
        if (htmlSuccesEventCallback != null) {

            if ( /\((.*)\)/.test(htmlSuccesEventCallback) ) {
                // #M21a — function-call shape unsupported; register a bare handler on window instead
                try { console.warn('[gina-form-event] function-call shape no longer supported on data-gina-form-event-on-submit-success — use a bare identifier and register the handler on window: '+ htmlSuccesEventCallback); } catch (e) {}
            } else {
                $form.on('success.hform',  window[htmlSuccesEventCallback])
            }
        }
        //data-gina-form-event-on-swap (#gh76 slice 2) -> afterswap.<id>.hform
        var htmlSwapEventCallback =  $form.target.getAttribute('data-gina-form-event-on-swap') || null;
        if (htmlSwapEventCallback != null) {
            if ( /\((.*)\)/.test(htmlSwapEventCallback) ) {
                // #M21a — function-call shape unsupported; register a bare handler on window instead
                try { console.warn('[gina-form-event] function-call shape not supported on data-gina-form-event-on-swap — use a bare identifier and register the handler on window: '+ htmlSwapEventCallback); } catch (e) {}
            } else {
                $form.on('afterswap.hform', window[htmlSwapEventCallback])
            }
        }
        //data-gina-form-event-on-submit-error
        var htmlErrorEventCallback =  $form.target.getAttribute('data-gina-form-event-on-submit-error') || null;
        if (htmlErrorEventCallback != null) {
            if ( /\((.*)\)/.test(htmlErrorEventCallback) ) {
                // #M21a — function-call shape unsupported; register a bare handler on window instead
                try { console.warn('[gina-form-event] function-call shape no longer supported on data-gina-form-event-on-submit-error — use a bare identifier and register the handler on window: '+ htmlErrorEventCallback); } catch (e) {}
            } else {
                $form.on('error.hform', window[htmlErrorEventCallback])
            }
        }
        // #R8 — data-gina-form-event-on-upload-progress (staged uploads: copied from
        // the file input's `data-gina-form-upload-on-progress` by the change handler)
        var htmlUploadProgressEventCallback = $form.target.getAttribute('data-gina-form-event-on-upload-progress') || null;
        if (htmlUploadProgressEventCallback != null) {
            if ( /\((.*)\)/.test(htmlUploadProgressEventCallback) ) {
                // #M21a — function-call shape unsupported; register a bare handler on window instead
                try { console.warn('[gina-form-event] function-call shape not supported on data-gina-form-event-on-upload-progress — use a bare identifier and register the handler on window: '+ htmlUploadProgressEventCallback); } catch (e) {}
            } else {
                $form.on('uploadProgress.hform', window[htmlUploadProgressEventCallback])
            }
        }

    }


    /**
     * destroy
     *
     * Unbinds a form and forgets its record. Fires `destroy.<id>` on the form (a `.on('destroy')`
     * handler runs), then — since #B585 — detaches the handlers consumers registered through
     * `.on()` as well, so a same-id form bound afterwards starts clean and a fresh `.on()` on it
     * registers. Only while the form is still in the document: a form destroyed AFTER it left the
     * document (a popin's content being replaced or cleared) keeps those handlers — they die with
     * the element, and an answer still on its way to it reaches them (the popin branch of the
     * send dispatches `success.<id>` on the old form after `loadContent()` has torn it down). Its
     * registry keys are released either way, so the same-id successor registers its own. A form
     * taken out of the document, destroyed, put back and bound again therefore keeps its old
     * `.on()` handlers: destroy it before detaching it when it is meant to come back.
     *
     * @param {string|object} [formId] - the form id (`#` tolerated), or an object carrying `.form`;
     *      omitted when called on a form record
     *
     * @example
     * gina.validator.$forms['signup'].destroy();
     * gina.validator.validateFormById('signup'); // the same element, bound again, once
     */
    var destroy = function(formId) {
        var $form = null, _id = formId;

        if ( !instance['$forms'] )
            throw new Error('`$forms` collection not found');


        if ( typeof(_id) == 'undefined') {
            if ( typeof(this.id) != 'undefined' && this.id != '' && this.id != null ) {
                _id  = this.id
            } else {
                throw new Error('[ FormValidator::destroy(formId) ] `formId` is missing')
            }
        }

        if ( typeof(_id) == 'string') {
            _id = _id.replace(/\#/, '')
        } else if ( typeof(_id) == 'object' && !Array.isArray(_id) ) { // weird exception
            var $target = _id.form;
            _id = $target.getAttribute('id') || 'form.'+uuid();

            $target.setAttribute('id', _id);// just in case

        } else {
            throw new Error('[ FormValidator::destroy(formId) ] `formId` should be a `string`');
        }

        if ( typeof(instance['$forms'][_id]) != 'undefined' ) {
            $form = instance['$forms'][_id]
        } else if ( typeof(this.binded) != 'undefined' ) {
            $form = this;
        }

        if ($form) {

            // #B585 — named, so it can detach itself by reference once it has run
            var onDestroyed = function(event) {

                cancelEvent(event);

                delete instance['$forms'][_id];
                event.currentTarget.removeEventListener(event.type, onDestroyed, false);
                if ( typeof(gina.events[event.type]) != 'undefined' ) {
                    delete gina.events[event.type];
                }
            };
            addListener(gina, $form.target, 'destroy.' + _id, onDestroyed);

            // remove the binding's own listeners
            $form = unbindForm($form);

            //triggerEvent(gina, instance['$forms'][_id].target, 'destroy.' + _id);
            triggerEvent(gina, $form.target, 'destroy.' + _id);

            // #B585 — then the handlers consumers registered through `.on()` (the declarative
            // `.hform` hooks included): they outlive a reBind(), not a destroy(). After the
            // destroy event, so a `.on('destroy')` handler has run first.
            // Detached by reference only while the form is still in the document — a form
            // destroyed after it left it (the popin teardown runs after the content was
            // replaced or cleared) keeps them: they die with the element, and the popin
            // branch of the send still dispatches `success.<id>` on that old form after
            // `loadContent()`, so the declared callback reaches it (regression measured on
            // the first cut: five e2e arms lost their success callback). The keys are
            // released either way, so the same-id successor registers its own.
            var isFormDetached = ( typeof($form.target.isConnected) == 'boolean' && !$form.target.isConnected );
            if ( Array.isArray($form.consumerListeners) ) {
                for (let i = 0, len = $form.consumerListeners.length; i < len; i++) {
                    let entry = $form.consumerListeners[i];
                    if ( !entry || !entry.el || typeof(entry.fn) != 'function' ) continue;
                    if ( isFormDetached ) {
                        // kept on the element that is going away
                    } else if ( entry.el.removeEventListener ) {
                        entry.el.removeEventListener(entry.evt, entry.fn, false);
                    } else if ( entry.el.detachEvent ) {
                        entry.el.detachEvent('on' + entry.evt, entry.fn);
                    }
                    let eId = ( typeof(entry.el.id) != 'undefined' && typeof(entry.el.id) != 'object' ) ? entry.el.id : ( entry.el.getAttribute ? entry.el.getAttribute('id') : null );
                    if ( typeof(gina.events[entry.evt]) != 'undefined' && gina.events[entry.evt] == eId ) {
                        delete gina.events[entry.evt];
                    }
                }
                $form.consumerListeners = [];
            }

        } else {
            throw new Error('[ FormValidator::destroy(formId) ] `'+_id+'` not found');
        }

    }

    /**
     * cleanupInstanceRules
     * Will remove _case_ condition for empty rules
     * Used to remove empty `@import` after `checkForRulesImports` is called
     *
     */
    var cleanupInstanceRules = function() {
        var rule = ( typeof(arguments[0]) != 'undefined' ) ? arguments[0] : instance.rules;
        for (let r in rule) {
            let props = Object.getOwnPropertyNames(rule[r]);
            let p = 0, pLen = props.length;
            let hasCases = false, caseName = null;
            while (p < pLen) {
                if ( /^\_case\_/.test(props[p]) ) {
                    hasCases = true;
                    caseName = props[p];
                    break;
                }
                p++
            }

            if ( !hasCases && typeof(rule[r]) == 'object') {
                cleanupInstanceRules(rule[r]);
            }

            if (caseName && Array.isArray(rule[r][caseName].conditions) && rule[r][caseName].conditions.length > 0) {
                let c = 0, len = rule[r][caseName].conditions.length;
                while (c < len) {
                    if (
                        typeof(rule[r][caseName].conditions[c].rules) != 'undefined'
                        && rule[r][caseName].conditions[c].rules.count() == 0
                    ) {
                        rule[r][caseName].conditions.splice(c, 1);
                        len--;
                        c--;
                    }
                    c++;
                }
            }
        }
    }

    var checkForRulesImports = function (rules) {
        // check if rules has imports & replace
        var rulesStr        = JSON.stringify(rules);
        var importedRules   = rulesStr.match(/(\"@import\s+[-_a-z A-Z 0-9/.]+\")/g) || [];
        // remove duplicate
        var filtered = [];
        for (let d = 0, dLen = importedRules.length; d < dLen; d++) {
            if (filtered.indexOf(importedRules[d]) < 0) {
                filtered.push(importedRules[d])
            }
        }
        importedRules = filtered;
        // TODO - complete mergingRules integration
        var mergingRules     = rulesStr.match(/(\"_merging(.*))(\s+\:|\:)(.*)(\",|\")/g)
        var isMerging       = false;
        if (!instance.rules) {
            instance.rules = {}
        }
        if (importedRules && importedRules.length > 0) {
            var ruleArr = [], rule = {}, tmpRule = null, re = null;
            for (let r = 0, len = importedRules.length; r<len; ++r) {
                let importPath = importedRules[r].replace(/(@import\s+|\"|\')/g, '');
                ruleArr = importPath.replace(/(@import\s+|\"|\')/g, '').split(/\s/g);
                // [""@import client/form", ""@import project26/edit demo/edit"]
                //console.debug('ruleArr -> ', ruleArr, importedRules[r]);
                for (let i = 0, iLen = ruleArr.length; i<iLen; ++i) {
                    tmpRule = ruleArr[i].replace(/\//g, '.').replace(/\-/g, '.');
                    if ( typeof(instance.rules[ tmpRule ]) != 'undefined' ) {
                        let rule = JSON.stringify(instance.rules[ tmpRule ]);
                        let strRule = JSON.parse(rule);
                        if ( typeof(strRule['_comment']) != 'undefined' ) {
                            strRule['_comment'] += '\n';
                        } else {
                            strRule['_comment'] = '';
                        }
                        strRule['_comment'] += 'Imported from `'+ importPath +'`';
                        rule = JSON.stringify(strRule);
                        rulesStr = rulesStr.replace(new RegExp(importedRules[r], 'g'), rule);
                        // also need to replace in instance.rules
                        instance.rules = JSON.parse(JSON.stringify(instance.rules).replace(new RegExp(importedRules[r], 'g'), '{}'));
                    } else {
                        console.warn('[formValidator:rules] <@import error> on `'+importedRules[r]+'`: rule `'+ruleArr[i]+'` not found. Ignoring.');
                        continue;
                    }
                }
                //console.debug('replacing ', importedRules[r]);
                re = new RegExp(importedRules[r]);
                isMerging = ( mergingRules && re.test(mergingRules.join()) ) ? true : false;
                if( isMerging ) {

                    for (let m = 0, mLen = mergingRules.length; m < mLen; m++) {
                        if ( re.test(mergingRules[m]) ) {
                            let tmpStr = JSON.stringify(rule);
                            tmpStr = tmpStr.substring(1, tmpStr.length-1);// removing ->{ ... }<-
                            // is last ?
                            if (m < mLen-1) {
                                tmpStr += ','
                            }
                            try {
                                rulesStr = rulesStr.replace( new RegExp(mergingRules[m], 'g'), tmpStr);
                                // also need to replace in instance.rules
                                instance.rules = JSON.parse(JSON.stringify(instance.rules).replace(new RegExp(mergingRules[m], 'g'), '{}'));
                            } catch (error) {
                                throw error
                            }
                        }
                    }

                }
                rule = {}
            }

            rules = JSON.parse(rulesStr);
            parseRules(rules, '');

            try {
                cleanupInstanceRules();
            } catch (err) {
                console.error(err.stack);
            }
        }

        return rules;
    }

    var init = function (rules) {

        if (gina.hasValidator) {

            instance = merge(instance, gina.validator);
            instance.on('init', function(event) {
                instance.isReady = true;
                triggerEvent(gina, instance.target, 'ready.' + instance.id, instance)
            })
        } else {
            setupInstanceProto();
            instance.on('init', function onValidatorInit(event) {
                // parsing rules
                if ( typeof(rules) != 'undefined' && rules.count() ) {
                    try {
                        parseRules(rules, '');
                        rules = checkForRulesImports(rules);
                        // making copy
                        if ( typeof(gina.forms.rules) == 'undefined' || !gina.forms.rules) {
                            gina.forms.rules = rules
                        } else { // inherits
                            gina.forms.rules = merge(gina.forms.rules, rules, true);
                        }
                        // update instance.rules
                        instance.rules = merge(instance.rules, JSON.clone(gina.forms.rules), true);
                    } catch (err) {
                        throw (err)
                    }
                }

                if ( !local.rules.count() ) {
                    local.rules = JSON.clone(instance.rules);
                }


                $validator.setOptions           = setOptions;
                $validator.getFormById          = getFormById;
                $validator.validateFormById     = validateFormById;
                $validator.resetErrorsDisplay   = resetErrorsDisplay;
                $validator.resetFields          = resetFields;
                $validator.handleErrorsDisplay  = handleErrorsDisplay;
                $validator.submit               = submit;
                $validator.send                 = send;
                $validator.unbind               = unbindForm;
                $validator.bind                 = bindForm;
                $validator.reBind               = reBindForm;
                $validator.bindRegion           = bindFormsInRegion;
                $validator.destroy              = destroy;

                var id          = null
                    , $target   = null
                    , i         = 0
                    , $forms    = []
                    , $allForms = document.getElementsByTagName('form');


                // form has rule ?
                for (var f=0, len = $allForms.length; f<len; ++f) {
                    // preparing prototype (need at least an ID for this)
                    // #B549 — bind only what the page opted in; a bare <form> is left
                    // untouched (no minted id, no $forms entry, no submit proxy), as the
                    // guide states. Explicit validateFormById()/getFormById() stay ungated.
                    if ( !isFormOptedIn($allForms[f], local.rules) ) { continue; }

                    if ($allForms[f].getAttribute) {
                        id = $allForms[f].getAttribute('id') || 'form.' + uuid();
                        if ( id !== $allForms[f].getAttribute('id') ) {
                            $allForms[f].setAttribute('id', id)
                        }
                    } else {
                        id = 'form.' + uuid();
                        $allForms[f].setAttribute('id', id)
                    }

                    //$allForms[f]['id'] = $validator.id = id;
                    $validator.id = id;

                    //if ( typeof($allForms[f].getAttribute('id')) != 'undefined' && $allForms[f].id != 'null' && $allForms[f].id != '') {

                        $validator.target = $allForms[f];
                        instance.$forms[id] = merge({}, $validator);

                        var customRule = $allForms[f].getAttribute('data-gina-form-rule');

                        if (customRule) {
                            customRule = customRule.replace(/\-|\//g, '.');
                            if ( typeof(rules) != 'undefined' ) {
                                // #SCS1e (2026-04-24) — replaced `eval('gina.forms.rules.' + customRule)`
                                // with a safe dot-path walker. `customRule` is user-controlled (read
                                // from the `data-gina-form-rule` HTML attribute); after the replace at
                                // line 2601 it is a pure dot-path like `account.signin_scope`. The old
                                // eval executed anything that parsed as JS — a crafted rule name such
                                // as `constructor.constructor("return process.exit()")()` would fire on
                                // lookup. The walker rejects any non-identifier character and returns
                                // undefined on missing path (the `typeof(local.rules[customRule]) ==
                                // 'undefined'` check at line 2606 then produces the usual user-facing
                                // "no rule found" error).
                                // instance.$forms[id].rules[customRule] = instance.rules[customRule] = local.rules[customRule] = merge(JSON.clone( eval('gina.forms.rules.'+ customRule)), instance.rules[customRule]);
                                // instance.$forms[id].rules[customRule] = instance.rules[customRule] = local.rules[customRule] = merge(eval('gina.forms.rules.'+ customRule), instance.rules[customRule]);
                                if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(customRule)) {
                                    throw new Error('Invalid form rule path: `' + customRule + '`');
                                }
                                var _scsSegments = customRule.split('.');
                                var _scsCur      = gina.forms.rules;
                                for (var _scsI = 0; _scsCur != null && _scsI < _scsSegments.length; _scsI++) {
                                    _scsCur = _scsCur[_scsSegments[_scsI]];
                                }
                                instance.$forms[id].rules[customRule] = instance.rules[customRule] = local.rules[customRule] = merge(JSON.clone(_scsCur), instance.rules[customRule]);
                            }
                            if ( typeof(local.rules[customRule]) == 'undefined' ) {
                                throw new Error('['+id+'] no rule found with key: `'+customRule+'`. Please check if json is not malformed @ /forms/rules/' + customRule.replace(/\./g, '/') +'.json');
                            }
                            customRule = instance.rules[customRule];
                        }

                        // finding forms handled by rules
                        if (
                            typeof(id) == 'string'
                            && typeof(local.rules[id.replace(/\-/g, '.')]) != 'undefined'
                            ||
                            typeof(customRule) == 'object'
                        ) {
                            $target = instance.$forms[id].target;
                            if (customRule) {
                                bindForm($target, customRule)
                            } else {
                                bindForm($target)
                            }

                            ++i
                        }
                        // TODO - remove this
                        // migth not be needed anymore
                        else {
                            // weird exception when having in the form an element with name="id"
                            if ( typeof($allForms[f].id) == 'object' ) {
                                delete instance.$forms[$allForms[f].id];

                                var _id = $allForms[f].attributes.getNamedItem('id').nodeValue || 'form.'+uuid();

                                $allForms[f].setAttribute('id', _id);
                                $allForms[f]['id'] = _id;

                                $validator.target = $allForms[f];
                                instance.$forms[_id] = merge({}, $validator);

                                $target = instance.$forms[_id].target;
                                if (customRule) {
                                    bindForm($target, customRule)
                                } else {
                                    bindForm($target)
                                }
                            } else {

                                $target = instance.$forms[$allForms[f].id].target;
                                if (customRule) {
                                    bindForm($target, customRule)
                                } else {
                                    bindForm($target)
                                }
                            }
                        }
                    //}

                }


                // #B175: no init-time XHR — send() creates a fresh local XHR
                // per submit (setupXhr() carries the same browser fallbacks).
                // This block was the source of the shared instance every
                // submit then reused.
                // was:
                // // setting up AJAX
                // if (window.XMLHttpRequest) { // Mozilla, Safari, ...
                //     xhr = new XMLHttpRequest();
                // } else if (window.ActiveXObject) { // IE
                //     try {
                //         xhr = new ActiveXObject("Msxml2.XMLHTTP");
                //     } catch (e) {
                //         try {
                //             xhr = new ActiveXObject("Microsoft.XMLHTTP");
                //         }
                //         catch (e) {}
                //     }
                // }



                instance.isReady = true;
                gina.hasValidator = true;
                gina.validator = instance;
                triggerEvent(gina, instance.target, 'ready.' + instance.id, instance);
            });

        }

        instance.initialized = true;
        return instance
    }

    var initForm = function ($form) {

        var customRule = null
            , rules = ( typeof(local.rules.count() > 0 ) ) ? local.rules : instance.rules
        ;

        if ($form.getAttribute) {
            id = $form.getAttribute('id') || 'form.' + uuid();
            if (id !== $form.getAttribute('id')) {
                $form.setAttribute('id', id)
            }
        } else {
            id = 'form.' + uuid();
            $form.setAttribute('id', id)
        }

        $form.id = $validator.id = id;

        if (typeof ($form.id) != 'undefined' && $form.id != 'null' && $form.id != '') {

            $validator.target = $form;
            instance.$forms[$form.id] = merge({}, $validator);

            customRule = $form.getAttribute('data-gina-form-rule');

            if (customRule) {
                customRule = customRule.replace(/\-|\//g, '.');
                if ( typeof(rules[customRule]) == 'undefined') {
                    customRule = null;
                    throw new Error('[' + $form.id + '] no rule found with key: `' + customRule + '`');
                } else {
                    customRule = rules[customRule]
                }
            }

            // finding forms handled by rules
            if (typeof ($form.id) == 'string' && typeof (rules[$form.id.replace(/\-/g, '.')]) != 'undefined') {
                $target = instance.$forms[$form.id].target;
                if (customRule) {
                    bindForm($target, customRule)
                } else {
                    bindForm($target)
                }

            } else {
                // weird exception when having in the form an element with name="id"
                if (typeof ($form.id) == 'object') {
                    delete instance.$forms[$form.id];

                    var _id = $form.attributes.getNamedItem('id').nodeValue || 'form.' + uuid();

                    $form.setAttribute('id', _id);
                    $form.id = _id;

                    $validator.target = $form;
                    instance.$forms[_id] = merge({}, $validator);

                    $target = instance.$forms[_id].target;
                    if (customRule) {
                        bindForm($target, customRule)
                    } else {
                        bindForm($target)
                    }
                } else {

                    $target = instance.$forms[$form.id].target;
                    if (customRule) {
                        bindForm($target, customRule)
                    } else {
                        bindForm($target)
                    }
                }
            }
        }
    }

    /**
     * parseRules - Preparing rules paths
     *
     * @param {object} rules
     * @param {string} tmp - path
     * */
    var parseRules = function(rules, tmp) {
        var _r = null;
        for (var r in rules) {

            if ( typeof(rules[r]) == 'object' && typeof(instance.rules[tmp + r]) == 'undefined' ) {

                _r = r;
                if (/\[|\]/.test(r) ) { // must be a real path
                    _r = r.replace(/\[/g, '.').replace(/\]/g, '');
                }

                instance.rules[tmp + _r] = rules[r];

                //delete instance.rules[r];
                parseRules(rules[r], tmp + _r +'.');
            }
        }
    }

    var getRuleObjByName = function(ruleName) {

        if ( typeof(local.rules[ruleName]) != 'undefined' ) {
            return local.rules[ruleName]
        }
        var rules = null;
        // just in case : many ways to access this method
        if ( typeof(instance.rules[ruleName]) == 'undefined' ) {
            parseRules(local.rules, '');
            local.rules = checkForRulesImports(local.rules);
            rules = local.rules[ruleName];
            if ( !rules ) {
                return {}
            }
        } else {
            rules = instance.rules[ruleName]
        }

        var ruleObj = JSON.clone(rules)
            , re = new RegExp('^'+ruleName)
            , propRe = new RegExp('^'+ruleName +'.')
            , propName = null
        ;

        var rulesFromPath = function(obj, keys, val, originalRuleObj, field, i, len) {
            if (!keys.length) {
                return
            }

            var _id = Object.getOwnPropertyNames(obj)[0];
            var _key = keys[0];
            var nextFieldName = null;
            if ( field == '') {
                field += _key;
                nextFieldName = field
            } else {
                nextFieldName =  field + '['+ _key + ']'
            }

            if ( keys.length == 1) {
                // obj[ _key ] =  (
                //     typeof(obj[ _key ]) == 'undefined'
                //     && typeof(val) == 'object'
                //     && Array.isArray(val)
                // ) ? [] : {} ;

                obj[ _id ] = merge(obj[ _id ], val, true);

                // if (
                //     typeof(originalRuleObj[nextFieldName]) != 'undefined'
                //     //&& typeof(originalRuleObj[nextFieldName][_key]) != 'undefined'
                // ) {

                //     originalRuleObj[nextFieldName] = val//merge(originalRuleObj[nextFieldName], val, true);
                //     //if ( typeof(originalRuleObj[nextFieldName][_key]) != 'undefined' ) {
                //     //    originalRuleObj[nextFieldName][_key] = val
                //     //}// else {
                //       //  originalRuleObj[nextFieldName][_key] = merge(originalRuleObj[nextFieldName][_key], val, true);
                //     //}


                // } else if (
                //     typeof(originalRuleObj[field]) != 'undefined'
                //     //&& typeof(originalRuleObj[field][_key]) != 'undefined'
                // ) {
                //     originalRuleObj[field] = val
                //     //originalRuleObj[field] = merge(originalRuleObj[field], val, true);
                //     //if ( typeof(originalRuleObj[field][_key]) != 'undefined' ) {
                //     //    originalRuleObj[field][_key] = val//merge(originalRuleObj[field][_key], val, true);
                //     //} //else {
                //      //   originalRuleObj[field] = merge(originalRuleObj[field], val, true);
                //     //}

                // }  else if ( typeof(originalRuleObj[_key]) != 'undefined' ) {
                //     originalRuleObj[_key] = val
                //    //originalRuleObj[_key] = merge(originalRuleObj[_key], val, true)
                // }


            } //else if ( typeof(originalRuleObj[nextFieldName]) != 'undefined' ) {
            //    field = nextFieldName;
            //}

            keys.splice(0,1);
            if (nextFieldName == _id) {
                rulesFromPath(obj[ _id ], keys, val, originalRuleObj, nextFieldName, i, len)
            } else if ( typeof(obj[ _id ]) != 'undefined' ) {
                rulesFromPath(obj[ _id ], keys, val, originalRuleObj, nextFieldName, i, len)
            } else {
                rulesFromPath(obj, keys, val, originalRuleObj, field, i, len)
            }

        }

        for (var prop in instance.rules) {
            if ( prop != ruleName && re.test(prop) ) {

                propName = prop.replace(propRe, '');
                if ( /\./.test(propName) ) {
                    var keys = propName.split(/\./g);
                    rulesFromPath( ruleObj, keys, instance.rules[prop], ruleObj, '',  0, ruleObj.count()-1 )
                }
            }
        }
        //cache rules
        local.rules[ruleName] = ruleObj;
        return ruleObj
    }


    /**
     * setByPath — Safe property setter that walks a segments array and
     * assigns a value at the terminal segment, creating intermediate
     * `{}` / `[]` based on the next segment's type (numeric → array,
     * otherwise object).
     *
     * @inner
     * @private
     *
     * @param {object|array} rootObj - Root container to mutate in place.
     * @param {array} segments - Path keys (numbers for array indices, strings for object props).
     * @param {*} value - Value to assign at the terminal segment.
     *
     * @returns {void}
     *
     * @example
     *   var root = {};
     *   setByPath(root, ['foo', 'bar'], 42);
     *   // root === { foo: { bar: 42 } }
     *
     * @example
     *   var root = {};
     *   setByPath(root, ['items', 0], 'first');
     *   // root === { items: ['first'] }
     */
    var setByPath = function(rootObj, segments, value) {
        var cur = rootObj;
        for (var i = 0; i < segments.length - 1; i++) {
            var seg = segments[i];
            if ( cur[seg] === undefined || cur[seg] === null ) {
                cur[seg] = (typeof segments[i + 1] === 'number') ? [] : {};
            }
            cur = cur[seg];
        }
        cur[segments[segments.length - 1]] = value;
    };


    /**
     * makeObjectFromArgs — Recursive builder of a nested object/array tree
     * from a flat segments array. Threads a `rootSegments` path through the
     * recursion and assigns at the terminal via `setByPath`.
     *
     * #M20: replaced the previous string-path accumulator and runtime
     * evaluation with the segments-array + safe setter (see `setByPath`
     * above).
     *
     * @inner
     * @private
     *
     * @param {array} _root - Initial path segments (overwritten in init branch on first call).
     * @param {array} args - Bracketed key sequence.
     * @param {object} _obj - Current sub-tree being walked.
     * @param {number} len - args.length.
     * @param {number} i - Current index into args.
     * @param {*} _value - Terminal value to assign.
     * @param {object} [_rootObj] - Accumulator root object (null on first call).
     *
     * @returns {Object} A `JSON.clone`d snapshot of the assembled root tree.
     */
    var makeObjectFromArgs = function(_root, args, _obj, len, i, _value, _rootObj) {

        var rootSegments = Array.isArray(_root) ? _root : ['rootObj'];
        var obj          = _obj || null;
        var value        = _value || null;
        var rootObj      = _rootObj || null;

        if (i == len) { // end
            setByPath(rootObj, rootSegments.slice(1), value);
            return JSON.clone(rootObj);
        }

        var key = args[i].replace(/^\[|\]$/g, '');

        // init root object
        if ( typeof(rootObj) == 'undefined' || !rootObj ) {
            rootObj = {};
            rootSegments = ['rootObj'];

            rootSegments.push((/^\d+$/.test(key)) ? parseInt(key, 10) : key);
            setByPath(rootObj, rootSegments.slice(1), obj);
        } else {
            rootSegments.push((/^\d+$/.test(key)) ? parseInt(key, 10) : key);
        }


        var nextKey = ( typeof(args[i + 1]) != 'undefined' ) ? args[i + 1].replace(/^\[|\]$/g, '') : null;
        var valueType = ( nextKey && parseInt(nextKey) == nextKey ) ? [] : {};
        if ( nextKey ) {
            setByPath(rootObj, rootSegments.slice(1), valueType);
        }

        if ( typeof(obj[key]) == 'undefined' ) {

            if (/^\d+$/.test(nextKey)) { // collection index ?
                obj[key] = [];
            } else {
                obj[key] = {};
            }

            ++i;
            return makeObjectFromArgs(rootSegments, args, obj[key], len, i, value, rootObj);
        }

        ++i;
        return makeObjectFromArgs(rootSegments, args, obj[key], len, i, value, rootObj);
    }



    /**
     * makeObject - Preparing form data
     *
     * @param {object} obj - data
     * @param {string\number\boolean} value
     * @param {array} string
     * @param {number} len
     * @param {number} i
     *
     * */
    var makeObject = function (obj, value, args, len, i) {

        if (i >= len) {
            return false
        }

        var key     = args[i].replace(/^\[|\]$/g, '');
        var nextKey = ( i < len-1 && typeof(args[i+1]) != 'undefined' ) ?  args[i+1].replace(/^\[|\]$/g, '') : null;

        if ( typeof(obj[key]) == 'undefined' ) {
            if (nextKey && /^\d+$/.test(nextKey)) {
                nextKey = parseInt(nextKey);
                obj[key] = []
            } else {
                obj[key] = {}
            }
        }

        var tmpObj = null;
        if ( Array.isArray(obj[key]) ) {
            //makeObjectFromArgs(obj[key], args, obj[key], args.length, 1, value);
            tmpObj = makeObjectFromArgs(key, args, obj[key], args.length, 1, value, null);
            obj[key] = merge(obj[key], tmpObj);
            makeObject(obj[key], value, args, len, i + 1);
        } else {
            if (i == len - 1) {
                obj[key] = value;
            }// else {
                makeObject(obj[key], value, args, len, i + 1)
            //}
        }
    }

    var formatData = formatDataFromString;

    // var formatData = function (data) {

    //     var args        = null
    //         , obj       = {}
    //         , key       = null
    //         , fields    = {}
    //         , altName   = null
    //     ;

    //     var makeFields = function(fields, isObject, data, len, i) {
    //         if (i == len ) { // exit
    //             return fields
    //         }

    //         var name = (isObject) ? Object.keys(data)[i] : i;

    //         if ( /\[(.*)\]/.test(name) ) {
    //             // backup name key
    //             key = name;
    //             // properties
    //             args    = name.match(/(\[[-_\[a-z 0-9]*\]\]|\[[-_\[a-z 0-9]*\])/ig);
    //             // root
    //             name    = name.match(/^[-_a-z 0-9]+\[{0}/ig);
    //             //altName = name.replace(/.*\[(.+)\]$/, "$1");

    //             if ( typeof(fields[name]) == 'undefined' ) {
    //                 fields[name] = ( Array.isArray(data[key]) ) ? [] : {};
    //             }
    //             // building object tree
    //             makeObject(obj, data[key], args, args.length, 0);

    //             fields[name] = merge(fields[name], obj);
    //             obj = {};

    //         } else { // normal case
    //             fields[name] = data[name];
    //         }
    //         name = null;
    //         altName = null;

    //         ++i;
    //         return makeFields(fields, isObject, data, len, i);
    //     }

    //     var len = ( typeof(data) == 'undefined' ) ? 0 : 1;// by default
    //     var isObject = false;
    //     if (Array.isArray(data)) {
    //         len = data.length;
    //     } else if ( typeof(data) == 'object' ) {
    //         len = data.count();
    //         isObject = true;
    //     }

    //     return makeFields(fields, isObject, data, len, 0);
    //     //return fields
    // }

    var checkForDuplicateForm = function(id) {
        // check for duplicate form ids
        var $allForms = document.getElementsByTagName('form');
        var dID = null, duplicateFound = {};
        for (var d = 0, dLen = $allForms.length; d < dLen; ++d) {
            dID = $allForms[d].getAttribute('id') || null;
            if ( typeof(duplicateFound[dID]) == 'undefined'  ) {
                duplicateFound[dID] = true;
            } else {
                if ( typeof(instance.$forms[dID]) != 'undefined' && !instance.$forms[dID].warned) {
                    if (gina.popinIsBinded) {
                        console.warn('Popin/Validator::bindForm($target, customRule): `'+ dID +'` is a duplicate form ID. If not fixed, this could lead to an undesirable behaviour.\n Check inside your popin content');
                    } else {
                        console.warn('Validator::bindForm($target, customRule): `'+ dID +'` is a duplicate form ID. If not fixed, this could lead to an undesirable behaviour.');
                    }
                    instance.$forms[dID].warned = true;
                }
            }
        }
    }


    var setObserver = function ($el) {
        var $formInstance = instance.$forms[$el.form.getAttribute('id')];
        var isDisabled = ( /^true$/i.test($el.disabled) ) ? true : false;
        if (
            isDisabled
            && typeof($formInstance.rule) != 'undefined'
            && typeof($formInstance.rule[$el.name]) != 'undefined'
            && typeof($formInstance.rule[$el.name].exclude) != 'undefined'
            && /^false$/i.test($formInstance.rule[$el.name].exclude)
        ) {
            isDisabled = false;
        }
        // var allowedTypes = allowedLiveInputTypes.slice();
        if (!/^(radio|text|hidden|password|number|date|email)$/i.test($el.type) || isDisabled) {
            return;
        }

        // Credits to `Maciej Swist` @https://stackoverflow.com/questions/42427606/event-when-input-value-is-changed-by-javascript
        var descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        var inputSetter = descriptor.set;

        //Then modify the "setter" of the value to notify when the value is changed:
        descriptor.set = function(val) {

            //changing to native setter to prevent the loop while setting the value
            Object.defineProperty(this, 'value', {set:inputSetter});

            var _evt = 'change.' + this.id;
            if ( val === this.value && val === this.defaultValue) {
                Object.defineProperty(this, 'value', descriptor);
                return;
            }
            if ( val === this.value) {
                //changing back to custom setter
                Object.defineProperty(this, 'value', descriptor);
                return;
            }

            this.value = val;
            // if (document.getElementById(this.id).value !== this.value) {
            //     document.getElementById(this.id).value = this.value;
            // }

            //Custom code triggered when $el.value is set
            console.debug('Value set: '+val);

            if ( typeof(gina.events[_evt]) != 'undefined' ) {
                console.debug('trigger event on: ', this.name, _evt);
                // #B1035 — a script's write is nobody's touch: read synchronously by the live listener
                this.ginaFormIsScriptWrite = true;
                triggerEvent(gina, this, _evt, val);
                delete this.ginaFormIsScriptWrite;
            }
            //changing back to custom setter
            Object.defineProperty(this, 'value', descriptor);
        }

        //Last add the new "value" descriptor to the $el element
        Object.defineProperty($el, 'value', descriptor);
    }

    /**
     * isCaseConditionTarget
     * #B884 — tells whether a `_case_<driver>` block of a rule set names `field` in the `rules` of
     * one of its conditions, i.e. whether a case can make that field required (or give it any rule)
     * while it has no rule of its own. An exact field-name key counts, and since #B921 a RegExp key
     * (`"/^item[/"`) that matches `field` counts too, read as `forEachField`'s expandCaseRegExpKeys reads
     * it (`[` and `]` literal, the flags kept, the block's driver left out, an invalid pattern skipped).
     * Before #B921 only exact keys counted: the live case merge skipped a RegExp key, so it never
     * applied there.
     *
     * @inner
     * @param {object} rules - the form's bound rule set (`$form.rules`)
     * @param {string} field - a control's name
     *
     * @returns {boolean} true when at least one condition's `rules` names `field`
     *
     * @example
     * isCaseConditionTarget({ _case_kind: { conditions: [{ case: 'b', rules: { extra: { isRequired: true } } }] } }, 'extra'); // true
     * isCaseConditionTarget({ ref: { isRequired: true } }, 'ref'); // false: a rule of its own, no case names it
     * isCaseConditionTarget({ _case_kind: { conditions: [{ case: 'b', rules: { '/^item[/': { isRequired: true } } }] } }, 'item[0][id]'); // true
     */
    var isCaseConditionTarget = function(rules, field) {
        if ( !rules || typeof(rules) != 'object' || typeof(field) != 'string' || field == '' ) {
            return false;
        }
        for (var c in rules) {
            if ( !/^\_case\_/.test(c) || !rules[c] || !Array.isArray(rules[c].conditions) ) continue;
            for (var i = 0, len = rules[c].conditions.length; i < len; ++i) {
                var condition = rules[c].conditions[i];
                if ( !condition || !condition.rules || typeof(condition.rules) != 'object' ) continue;
                if ( Object.prototype.hasOwnProperty.call(condition.rules, field) ) {
                    return true;
                }
                // #B921 — a RegExp key that matches the field, as forEachField expands it
                if ( c.replace(/^\_case\_/, '') == field ) continue;
                for (var key in condition.rules) {
                    if ( !/^\//.test(key) ) continue;
                    try {
                        var keyPattern = key.match(/\/(.*)\//).pop();
                        var keyRe = new RegExp(keyPattern.replace(/\[/g, '\\[').replace(/\]/g, '\\]'), key.replace('/'+ keyPattern +'/', ''));
                        if ( keyRe.test(field) ) {
                            return true;
                        }
                    } catch (err) {
                        // a pattern the engine rejects is skipped (forEachField warns about it)
                    }
                }
            }
        }
        return false;
    }

    /**
     * addLiveForInput
     * Wires one form control for live checking: registers the gina event
     * name(s) the control's validation handler consumes, plus the handler
     * itself (field pass + whole-form silent pass -> updateSubmitTriggerState).
     * Text-like controls register change./keyup./focusin./focusout.<id>;
     * radios and checkboxes register changed.<id> (dispatched by their
     * update relays); a radio ALSO registers change.<id> (#B228) because the
     * form-level change proxy is the only dispatcher that fires on a user
     * pick and it only dispatches names that are registered.
     *
     * A control is wired when it has a rule, or — since #B884 — when a `_case_` condition names it
     * (`isCaseConditionTarget`): its field pass finds no rule, and only the whole-form pass writes the
     * submit trigger for it (#B922). Admitted input types (#B886): radio,
     * checkbox, text, hidden, password, number, email, tel, url, search, and the date/time family
     * (date, time, datetime-local, month, week).
     *
     * A check that waits (the keyup debounce, the deferred radio and checkbox pass) stops without
     * touching anything when, by the time it runs, its form has no record any more (`destroy()`) or
     * the field has left its form (#B1069).
     *
     * @inner
     * @param {object} $form - form instance record (`instance.$forms[id]` shape: `.rules`, `.target`)
     * @param {object} $el - control to wire (DOMObject)
     * @param {number} liveCheckTimer - shared debounce timer handle
     * @param {boolean} [isOtherTagAllowed=false] - admit non-input/textarea tags (selects, FACEs)
     *
     * @returns {undefined}
     * */
    var addLiveForInput = function($form, $el, liveCheckTimer, isOtherTagAllowed) {

        if (typeof(isOtherTagAllowed) == 'undefined' ) {
            isOtherTagAllowed = false;
        }
        var rules = $form.rules;
        // #B585 — the ledger of listeners this binding attaches (created here too, for a record
        // handed in by a caller that did not go through bindForm)
        if ( !Array.isArray($form.boundListeners) ) { $form.boundListeners = []; }
        var $formInstance = instance.$forms[$el.form.getAttribute('id')];
        var isDisabled = ( /^true$/i.test($el.disabled) ) ? true : false;
        if (
            isDisabled
            && typeof($formInstance.rule) != 'undefined'
            && typeof($formInstance.rule[$el.name]) != 'undefined'
            && typeof($formInstance.rule[$el.name].exclude) != 'undefined'
            && /^false$/i.test($formInstance.rule[$el.name].exclude)
        ) {
            isDisabled = false;
        }
        // allowedLiveInputTypes
        // #B886 — tel, url, search and the date/time family were left out, so a field of such a
        // type got no live listener even with a rule: typing never re-evaluated the submit trigger.
        // range and color stay out (not measured).
        // was: /^(radio|checkbox|text|hidden|password|number|date|email)$/i
        if ( /^(radio|checkbox|text|hidden|password|number|date|email|tel|url|search|time|datetime-local|month|week)$/i.test($el.type) && !isDisabled  || isOtherTagAllowed && !isDisabled ) {
            var field = $el.name;
            var localRule = rules[field] || null;
            // #B884 — a field with no rule of its own that a `_case_` condition names is wired too:
            // the case writes its rule into the store later (forEachField), and without a listener
            // typing into it never re-evaluated the submit trigger.
            var isCaseTarget = ( !localRule ) ? isCaseConditionTarget(rules, field) : false;
            if ( !localRule ) {
                checkForRuleAlias(rules, $el);

                // was: if ( typeof(rules[field]) == 'undefined' )
                if ( typeof(rules[field]) == 'undefined' && !isCaseTarget )
                    return;
            }
            // data-gina-form-live-check-enabled
            // with local rule (or, #B884, named by a `_case_` condition)
            // was: if ( $form.target.dataset.ginaFormLiveCheckEnabled && localRule)
            if ( $form.target.dataset.ginaFormLiveCheckEnabled && (localRule || isCaseTarget) ) {

                var eventsList = [], _evt = null, _e = 0;
                if ( !/^(radio|checkbox)$/i.test($el.type) ) {
                    // #B585 — a call to the browser's own addEventListener (with gina's 4-argument
                    // shape) stood here: it registered nothing useful on `window` and kept every
                    // live-checked field alive there. The `focusout.<id>` handler registered below
                    // clears the live-check timer.

                    // BO Livecheck local events
                    _evt = 'change.'+$el.id;
                    if ( typeof(gina.events[_evt]) == 'undefined' ) {
                        eventsList[_e] = _evt;
                        ++_e;
                    }

                    _evt = 'keyup.'+$el.id;
                    if ( typeof(gina.events[_evt]) == 'undefined' ) {
                        eventsList[_e] = _evt;
                        ++_e;
                    }
                    _evt = 'focusin.'+$el.id;
                    if ( typeof(gina.events[_evt]) == 'undefined' ) {
                        eventsList[_e] = _evt;
                        ++_e;
                    }
                    _evt = 'focusout.'+$el.id;
                    if ( typeof(gina.events[_evt]) == 'undefined' ) {
                        eventsList[_e] = _evt;
                        ++_e;
                    }
                    // EO Livecheck local events
                } else {
                    if ( /^(radio|checkbox)$/i.test($el.type) ) {
                        _evt = 'changed.'+$el.id;
                    } else {
                        _evt = 'change.'+$el.id;
                    }

                    if ( typeof(gina.events[_evt]) == 'undefined' ) {
                        eventsList[_e] = _evt;
                        ++_e;
                    }
                    // #B228 -- a RADIO also listens on the proxy-dispatched name: the
                    // form-level change proxy dispatches `change.<id>` only when that
                    // exact name is registered, and nothing else fires on a user pick
                    // (the click proxy short-circuits into updateRadio, which never
                    // dispatches; the bare-id relay has no live trigger) -- so the
                    // `changed.<id>` registration above was consume-only dead wiring
                    // on the pick path and the submit trigger kept its bind-time
                    // state forever. The handler's radio arm has accepted
                    // `change.`-typed events all along; checkboxes stay on their
                    // working relay (change proxy -> updateCheckBox -> `changed.<id>`).
                    if ( /^radio$/i.test($el.type) ) {
                        _evt = 'change.'+$el.id;
                        if ( typeof(gina.events[_evt]) == 'undefined' ) {
                            eventsList[_e] = _evt;
                            ++_e;
                        }
                    }
                }

                if (eventsList.length > 0) {
                    var once = false;
                    $form.boundListeners.push({ el: $el, evt: eventsList, fn:
                    addListener(gina, $el, eventsList, function(event) {
                        event.preventDefault();
                        clearTimeout(liveCheckTimer);
                        // #B1037 — a reset restores values, it touches nothing: `resetFields` ends with the
                        // one pass of a reset. Read before the radio and checkbox `once` logic: their pass is
                        // deferred, so it would run after the reset has cleared the display.
                        var $liveForm = instance.$forms[event.target.form.getAttribute('id')];
                        if ( $liveForm.isBeingReseted ) {
                            return false;
                        }
                        if ( !once && /^changed\./i.test(event.type) || !once && /^(radio|checkbox)$/i.test(event.target.type) ) {
                            once = true;
                        } else if (once && /^changed\./i.test(event.type) || once && /^(radio|checkbox)$/i.test(event.target.type) ) {
                            return false;
                        }

                        if (
                            typeof(instance.$forms[event.target.form.getAttribute('id')].isSubmitting) != 'undefined'
                            && /true/i.test(instance.$forms[event.target.form.getAttribute('id')].isSubmitting)
                        ) {
                            return false;
                        }

                        // #B1035 — a script's write re-checks the form and updates the gate and the store, but
                        // paints only what already shows: a message may change or clear, a new one waits for a
                        // touch. Same box as handleErrorsDisplay: the classes sit on the wrapper's parent.
                        var $errorBox = ( /form\-item\-wrapper$/.test(event.target.parentNode.className) ) ? event.target.parentNode.parentNode : event.target.parentNode;
                        // A radio stays out: `updateRadio` writes a boolean pair's value through the setter on the
                        // user's own pick, and that dispatch is the pick's live check.
                        var isQuietWrite = !!event.target.ginaFormIsScriptWrite && !/^radio$/i.test(event.target.type) && !/form\-item\-(error|warning)/.test($errorBox.className);

                        // #B1037 — a pass that started before a reset (an async `query` verdict, a deferred
                        // radio pass, the keyup timer) must not paint the restored form; it leaves the
                        // flags its end would have left
                        var resetCountAtStart = $liveForm.resetCount || 0;
                        var isStaleAfterReset = function() {
                            if ( ( $liveForm.resetCount || 0 ) == resetCountAtStart ) {
                                return false;
                            }
                            $liveForm.isValidating = false;
                            once = false;
                            return true;
                        };

                        var processEvent = function() {

                            // #B1069 — this check waited (the keyup debounce, the radio and checkbox 0 ms pass)
                            // and the form went meanwhile: `destroy()` dropped its record, or the field left the
                            // form. Nothing is left to check or paint; reading the record here threw.
                            if ( !event.target.form || typeof(instance.$forms[event.target.form.getAttribute('id')]) == 'undefined' ) {
                                return;
                            }

                            if ( isStaleAfterReset() ) {
                                return;
                            }

                            if ( !/^(password)$/i.test(event.target.type) ) {
                                console.debug('processing: ' + event.target.name+ '/'+ event.target.id);
                            }

                            // Do not validate `onChange` if `input value` === `orignal value`
                            // Or else, you will get an endless loop
                            if (
                                // ignoring checkbox & radio because value for both have already changed
                                !/^(radio|checkbox)$/i.test(event.target.type)
                                && event.target.value === event.target.defaultValue
                                && event.target.value != ''
                            ) {
                                //resetting error display
                                var errors = instance.$forms[event.target.form.getAttribute('id')].errors;
                                if (!errors || errors.count() == 0) {
                                    handleErrorsDisplay(event.target.form, {}, null, event.target.name);
                                    return cancelEvent(event);
                                } else if ( !isQuietWrite ) {
                                    handleErrorsDisplay(event.target.form, errors, null, event.target.name);
                                }
                            }


                            var localField = {}, $localField = {};
                            localField[event.target.name]     = event.target.value;
                            $localField[event.target.name]    = event.target;

                            instance.$forms[event.target.form.getAttribute('id')].isValidating = true;
                            var onLiveValidation = function(result){
                                if ( isStaleAfterReset() ) {
                                    return;
                                }
                                // instance.$forms[event.target.form.getAttribute('id')].isValidating = false;
                                //console.debug('validation on processEvent(...) ', result);

                                var isFormValid = result.isValid();
                                //console.debug('onSilentPreGlobalLiveValidation: '+ isFormValid, result);
                                // #B1035 — a quiet write paints nothing new; a valid verdict still clears
                                if ( isFormValid || !isQuietWrite ) {
                                    if (isFormValid) {
                                        //resetting error display
                                        // #B922 — a field wired only because a `_case_` condition names it (#B884)
                                        // has no rule in this pass, which therefore reads valid: its `true` cleared
                                        // the native `disabled` a page script had set, before the whole-form pass
                                        // below gated the form. For such a field the whole-form pass alone writes
                                        // the submit trigger.
                                        // was: handleErrorsDisplay(event.target.form, {}, result.data, event.target.name);
                                        handleErrorsDisplay(event.target.form, {}, result.data, event.target.name, isCaseTarget);
                                    } else {
                                        handleErrorsDisplay(event.target.form, result.error, result.data, event.target.name);
                                    }
                                }
                                //updateSubmitTriggerState( event.target.form, isFormValid );
                                // data-gina-form-required-before-submit
                                //console.debug('====>', result.isValid(), result);

                                // Global check required: on all fields
                                var $gForm = event.target.form, gFields = null, $gFields = null, gRules = null;
                                var gValidatorInfos = excludeWithheldAutofill(getFormValidationInfos($gForm, rules)); // #B478
                                gFields  = gValidatorInfos.fields;
                                $gFields = gValidatorInfos.$fields;
                                var formId = $gForm.getAttribute('id');
                                gRules   = instance.$forms[formId].rules;
                                // Don't be tempted to revome fields that has already been validated
                                instance.$forms[formId].isValidating = true;
                                var onSilentGlobalLiveValidation = function(gResult){
                                    instance.$forms[formId].isValidating = false;
                                    if ( isStaleAfterReset() ) {
                                        return;
                                    }
                                    console.debug('['+ formId +'] onSilentGlobalLiveValidation: '+ gResult.isValid(), gResult, gFields);
                                    // var isFormValid = ( gResult.isValid() && instance.$forms[formId].errors && instance.$forms[formId].errors.count() == 0 )? true : false;
                                    var isFormValid = gResult.isValid();
                                    // var isFormValid = gResult.isValid();
                                    if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                                        // update toolbar
                                        if (!gina.forms.errors)
                                            gina.forms.errors = {};

                                        var objCallback = {
                                            id      : formId,
                                            errors  :  gResult.error || {}
                                        };

                                        window.ginaToolbar.update('forms', objCallback);
                                    }


                                    if ( !isFormValid && gResult.error ) {
                                        // Fixed on 2025-03-16 - we need past and live errors
                                        instance.$forms[ $el.form.getAttribute('id') ].errors = merge(result.error, gResult.error);
                                        // Fixed on 2026-04-09 - only display errors for the touched field,
                                        // not all fields from the global pass. The global pass determines
                                        // submit button state; untouched fields should not show errors
                                        // until the user interacts with them or submits.
                                        var _touchedField = event.target.name;
                                        if ( typeof(gResult.error[_touchedField]) != 'undefined' && !isQuietWrite ) {
                                            refreshWarning($gFields[_touchedField]);
                                            handleErrorsDisplay($gForm, gResult.error, gResult.data, _touchedField);
                                        }
                                    }
                                    // #B136 — the fresh global pass is VALID but the store still
                                    // holds errors from an earlier pass (e.g. a cross-field
                                    // comparison fixed by ANOTHER control's change: a checkbox
                                    // handler raising the compared field). Every stored error is
                                    // stale — clear each previously-errored field's display, not
                                    // just the touched field's, so the re-enabled submit trigger
                                    // never sits beside a stale blocking-error message.
                                    // handleErrorsDisplay's empty-errors path also prunes the
                                    // per-field bookkeeping; new errors are never rendered here
                                    // (untouched-field display still waits for interaction or
                                    // submit).
                                    else if ( isFormValid && instance.$forms[formId].errors && instance.$forms[formId].errors.count() > 0 ) {
                                        var staleErrors = instance.$forms[formId].errors;
                                        instance.$forms[formId].errors = {};
                                        for (var staleField in staleErrors) {
                                            handleErrorsDisplay($gForm, {}, null, staleField);
                                        }
                                    }
                                    // Fixed on 2025-03-16
                                    // Eg.: input select change impacting another element: solve `no more errors`
                                    else if ( instance.$forms[formId].errors && !instance.$forms[formId].errors.count() ) {
                                        // recheck if valid
                                         //resetting error display
                                         instance.$forms[ formId ].errors = {};
                                         console.debug('resetting field: '+ $el.name);
                                         liveCheckErrors[formId] = {};
                                        //  $form.dataset.ginaFormIsResetting = true;
                                         handleErrorsDisplay($gForm, {}, null, $el.name);
                                    }

                                    updateSubmitTriggerState( $gForm, isFormValid);

                                    once = false;
                                };
                                onSilentGlobalLiveValidation.isSilentPass = isQuietWrite;
                                validate($gForm, gFields, $gFields, gRules, onSilentGlobalLiveValidation);

                            };
                            onLiveValidation.isSilentPass = isQuietWrite;
                            validate(event.target, localField, $localField, $form.rules, onLiveValidation);


                            return;
                        }

                        // radio & checkbox only
                        if (
                            /^changed\./i.test(event.type)
                            ||
                            /^change\./i.test(event.type)
                            && event.target.type == 'radio'
                        ) {
                            var i = 0;
                            return function(once, i) {
                                if (i > 0) return;
                                ++i;
                                return setTimeout(() => {
                                    console.debug(' changed .... '+$el.id);
                                    processEvent();
                                }, 0);

                            }(once, i)

                        }
                        // other inputs & textareas
                        else if ( /^focusin\./i.test(event.type) ) {
                            // #B319 — not on the answer focus: when a refused submit
                            // moves focus to the first invalid field, the message it
                            // just rendered must survive its own delivery.
                            if (
                                /\-error/.test($el.parentNode.className)
                                && !isAnswerFocusInProgress
                            ) {
                                console.debug('#1 you just focusin ....'+$el.id, $el.value, instance.$forms[ $el.form.getAttribute('id') ].isValidating);
                                refreshWarning($el);
                            }
                        }
                        else if ( /^focusout\./i.test(event.type) ) {
                            if ( /\-warning/.test($el.parentNode.className) ) {
                                console.debug('#1 you just focusout ....'+$el.id, $el.value);
                                // Removed on 2025-03-16
                                instance.$forms[ $el.form.getAttribute('id') ].isValidating = false;

                                refreshWarning($el);
                                // in case error context is changed by another task
                                handleErrorsDisplay($el.form, instance.$forms[ $el.form.getAttribute('id') ].errors, null, $el.name);
                            }
                        }
                        else if ( /^keyup\./i.test(event.type) ) {
                            $el.ginaFormValidatorTestedValue = $el.value;
                            liveCheckTimer = setTimeout( function onLiveCheckTimer() {
                                // Do not trigger for copy/paste events
                                if ( ['91', '17', '16'].indexOf(''+event.keyCode) > -1  && keyboardMapping.count() == 0) {
                                    //console.debug('mapping ', keyboardMapping);
                                    return;
                                }

                                // Fixed on 2025-03-16:
                                // Treat TAB as focus in/out
                                // if ( ['9'].indexOf(''+event.keyCode) > -1 ) {

                                //     console.debug('[TAB] you just focusout from "'+ instance.$forms[ $el.form.getAttribute('id') ].lastFocused[1].id +'" to "'+ $el.id +'"');
                                //     var $gForm = event.target.form, gFields = null, $gFields = null, gRules = null;
                                //     var gValidatorInfos = getFormValidationInfos($gForm, rules);
                                //     gFields  = gValidatorInfos.fields;
                                //     $gFields = gValidatorInfos.$fields;
                                //     var formId = $gForm.getAttribute('id');
                                //     gRules   = instance.$forms[formId].rules;
                                //     // Don't be tempted to revome fields that has already been validated
                                //     instance.$forms[formId].isValidating = true;
                                //     validate($gForm, gFields, $gFields, gRules, function onSilentGlobalLiveValidation(gResult){
                                //         instance.$forms[formId].isValidating = false;
                                //         console.debug('['+ formId +'] [9] onSilentGlobalLiveValidation: '+ gResult.isValid(), gResult, gFields);
                                //         var isFormValid = ( gResult.isValid() && instance.$forms[formId].errors && instance.$forms[formId].errors.count() == 0 )? true : false;
                                //         // var isFormValid = gResult.isValid();
                                //         if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                                //             // update toolbar
                                //             if (!gina.forms.errors)
                                //                 gina.forms.errors = {};

                                //             var objCallback = {
                                //                 id      : formId,
                                //                 errors  :  gResult.error || {}
                                //             };

                                //             window.ginaToolbar.update('forms', objCallback);
                                //         }


                                //         if ( !isFormValid && gResult.error ) {
                                //             // Fixed on 2025-03-16 - we need past and live errors
                                //             instance.$forms[ $el.form.getAttribute('id') ].errors = merge(result.error, gResult.error);
                                //             // Fixed on 2025-03-16
                                //             for (let eField in instance.$forms[ $el.form.getAttribute('id') ].errors) {
                                //                 refreshWarning($gFields[eField]);
                                //                 handleErrorsDisplay($gForm, instance.$forms[ $el.form.getAttribute('id') ].errors, gResult.data, eField);
                                //             }
                                //         }
                                //         // Fixed on 2025-03-16
                                //         // Eg.: input select change impacting another element: solve `no more errors`
                                //         else if ( instance.$forms[formId].errors && !instance.$forms[formId].errors.count() ) {
                                //             // recheck if valid
                                //              //resetting error display
                                //              instance.$forms[ formId ].errors = {};
                                //              console.debug('resetting field: '+ $el.name);
                                //              liveCheckErrors[formId] = {};
                                //             //  $form.dataset.ginaFormIsResetting = true;
                                //              handleErrorsDisplay($gForm, {}, null, $el.name);
                                //         }

                                //         updateSubmitTriggerState( $gForm, isFormValid);

                                //         once = false;
                                //     });
                                //     // var $previeousEl = document.getElementById(instance.$forms[ $el.form.getAttribute('id') ].lastFocused[1].id);
                                //     // var errors = instance.$forms[ $previeousEl.form.getAttribute('id') ].errors;
                                //     // var isFormValid = (!errors[$previeousEl.name]) ? true : false;
                                //     // console.debug('[TAB] you just focusout from "'+ instance.$forms[ $el.form.getAttribute('id') ].lastFocused[1].id +'" to "'+ $el.id +'"', "errors: ", errors);
                                //     // if (errors && errors.count() > 0 ) {
                                //     //     instance.$forms[ $previeousEl.form.getAttribute('id') ].isValidating = false;
                                //     //     isFormValid = false;
                                //     // }
                                //     // refreshWarning($previeousEl);
                                //     // // // in case error context is changed by another task
                                //     // handleErrorsDisplay($previeousEl.form, errors, null, $previeousEl.name);
                                //     // updateSubmitTriggerState( $el.form, isFormValid);
                                //     return;
                                // }


                                console.debug('[A]['+keyboardMapping.count()+'] keyup ('+ event.keyCode +') .... '+$el.id, $el.value, ' VS ',$el.ginaFormValidatorTestedValue + '(old)');
                                processEvent();
                            }, 1000);
                        }
                        else if (/^change\./i.test(event.type) && !/^(checkbox)$/i.test(event.target.type) ) {
                            console.debug(' change .... '+$el.id);
                            processEvent();
                        }
                    }) });
                }
            }
        }
        return;
    }



    /**
     * autoCompleteReadonlyMark
     * The value handleAutoComplete writes into a field's `readonly` attribute. It tells gina's
     * own mark from a `readonly` the page wrote (`""` or `readonly`, in its markup or from a
     * script), and a clone of a bound field carries it, which an expando would not.
     *
     * @constant
     * @inner
     * @type {string}
     */
    var autoCompleteReadonlyMark = 'gina';

    /**
     * handleAutoComplete
     * Keeps a field with `autocomplete="off"` out of Safari's AutoFill, which ignores
     * the attribute but skips a readonly control when it fills a form: the field stays
     * `readonly` except while it has focus. Every key stays native (#B1055, #B1063,
     * #B1064: a keydown rebuild here reversed text on `email` and `number`, trapped Tab,
     * dropped Enter, `maxlength` and the `input` event, and did not stop Safari's list).
     *
     * Gated to REAL Safari at the registerForLiveChecking call site (#B135):
     * Chromium UAs carry the Safari token but were never this workaround's
     * target — they get native behavior. A `readonly` the page wrote stays the page's: the
     * call site skips a field that binds with one, and focus lifts only gina's own mark. A field
     * that already has focus when it binds takes the mark on blur (#B1067), and unbindForm lifts
     * the mark with the binding (#B1068).
     *
     * @inner
     * @param {object} $el HTMLElement
     * @returns {void}
     */
    var handleAutoComplete = function($el) {

        // #B1067 — a field that already has focus gets no `focusin` to lift the mark: it takes it on blur
        if ( $el !== document.activeElement ) {
            $el.setAttribute('readonly', autoCompleteReadonlyMark);
        }
        // #B585 — the form that owns the field carries the ledger unbindForm drains; resolved
        // tolerantly, so a harness that hands the handler a bare element still runs it
        var $ownerForm = ( $el.form && typeof(instance) != 'undefined' && instance && instance.$forms )
            ? ( instance.$forms[$el.form.getAttribute('id')] || null )
            : null;
        if ( $ownerForm && !Array.isArray($ownerForm.boundListeners) ) { $ownerForm.boundListeners = []; }
        var ledger = ( $ownerForm ) ? $ownerForm.boundListeners : [];
        ledger.push({ el: $el, evt: 'focusout.'+ $el.id, fn:
        addListener(gina, $el, 'focusout.'+ $el.id, function(event) {
            event.preventDefault();

            var $_el = event.currentTarget;
            triggerEvent(gina, $_el, 'change.'+ $_el.id);
            // a `readonly` the page set while the field had focus stays as the page wrote it
            if ( !$_el.hasAttribute('readonly') ) {
                $_el.setAttribute('readonly', autoCompleteReadonlyMark);
            }
        }) });
        ledger.push({ el: $el, evt: 'focusin.'+ $el.id, fn:
        addListener(gina, $el, 'focusin.'+ $el.id, function(event) {
            event.preventDefault();
            if ( event.currentTarget.getAttribute('readonly') == autoCompleteReadonlyMark ) {
                event.currentTarget.removeAttribute('readonly');
            }
        }) });
    }

    /**
     * warnSharedFieldId
     * #B1036 — `gina.events['registered.<id>']`, `change.<id>` and `keyup.<id>` are global and keyed by
     * the id, so of two controls that share an id only the first gets a value setter and a live listener.
     * Nothing else would say so: the second field shows no error and its form's submit control stays
     * gated while the user types. Warns once per form and id; never throws, this runs inside a bind.
     *
     * @inner
     * @param {object} $form - the form's record
     * @param {object} $el - the control whose registration was refused
     * @returns {void}
     *
     * @example
     * warnSharedFieldId(instance.$forms['second'], document.querySelector('#second [name="ref"]'));
     */
    var warnedSharedFieldIds = {};
    var warnSharedFieldId = function($form, $el) {
        var formId = ( $form.target ) ? $form.target.getAttribute('id') : '';
        var key = formId + '#' + $el.id;
        if ( warnedSharedFieldIds[key] ) {
            return;
        }
        try {
            if ( document.querySelectorAll('[id="'+ $el.id.replace(/["\\]/g, '\\$&') +'"]').length > 1 ) {
                warnedSharedFieldIds[key] = true;
                console.warn('[FormValidator] form `#'+ formId +'`: the id `'+ $el.id +'` is used more than once in this page, so this field gets no live check: give each control its own id.');
            }
        } catch (err) {
            // an id no selector can quote: nothing to say about it
        }
    }

    var registerForLiveChecking = function($form, $el) {
        // A form-associated custom element (FACE) is the only hyphenated tagName that
        // reaches this point (collected via getOwnedFaces). It exposes its own `.value`
        // accessor and commits via a composed bubbling `change`, so it must NOT go through
        // the HTMLInputElement value-setter interception (setObserver) — that would clobber
        // the element's own accessor. Its live-check rides the existing form-level /
        // reassociated `change` proxy; no `input`-event wiring is added (a FACE commits via
        // `change` per the author contract, and gina has no `input` proxy for native inputs).
        var isCustomEl = ( $el.tagName.indexOf('-') > -1 );
        // Filter supported elements
        if ( !isCustomEl && !/^(input|textarea)$/i.test($el.tagName) ) {
            return
        }
        if ( typeof(gina.events['registered.' + $el.id]) != 'undefined' ) {
            warnSharedFieldId($form, $el);
            return
        }
        // Mutation obeserver - all but type == files, and custom elements (hazard a)
        if ( !isCustomEl && !/^file$/i.test($el.type) ) {
            setObserver($el);
        }
        var liveCheckTimer = null
        switch ($el.tagName.toLowerCase()) {

            case 'textarea':
                addLiveForInput($form, $el, liveCheckTimer, true);
                break;
            default:
                // For a FACE, pass isOtherTagAllowed=true so addLiveForInput enters its
                // body (a custom element has no input `type` to match its own gate) and
                // registers `change.<id>` — re-dispatched by the form-level / reassociated
                // change proxy when the FACE fires its composed bubbling `change`.
                addLiveForInput($form, $el, liveCheckTimer, isCustomEl);
                if ( !isCustomEl ) {
                    // Bypass Safari autocomplete (native inputs only)
                    // #B135 — REAL Safari only: every Chromium UA (Chrome/Edge/
                    // Brave/Opera...) also carries the "Safari/537.36" token, so
                    // the bare /safari/i test matched them all and ran this
                    // WebKit workaround where it was never intended (see the
                    // handleAutoComplete header). WebKit-on-iOS third-party
                    // browsers (CriOS/FxiOS/EdgiOS — no "Chrome"/"Chromium"
                    // token) stay matched on purpose: they run Safari's engine.
                    // A `readonly` the page wrote stays (#B1064); gina's own mark comes back on
                    // a re-bind, and in a clone of a bound field.
                    var isAutoCompleteField = $el.getAttribute('autocomplete');
                    if (
                        /safari/i.test(navigator.userAgent)
                        && !/chrom(e|ium)/i.test(navigator.userAgent)
                        && isAutoCompleteField
                        && /^(off|false)/i.test(isAutoCompleteField)
                        && ( !$el.hasAttribute('readonly') || $el.getAttribute('readonly') == autoCompleteReadonlyMark )
                    ) {
                        handleAutoComplete($el)
                    }
                }
                break;
        }
        gina.events['registered.' + $el.id] = $el.id;
    }

    /**
     * bindUploadResetOrDeleteTrigger
     *
     * Binds the reset (staged file) or delete (saved file) control of the file at `index`: the
     * element `<input id>-<index>-<bindingType>-trigger`, or the id the input declares through
     * `data-gina-form-upload-<bindingType>-trigger`. A control already bound is left as it is.
     * Warns when the control is missing only where the page had to provide it: a delete control,
     * or a declared id. A reset control missing under its default id is created by gina when the
     * staging succeeds (#B292).
     *
     * @inner
     * @param {string} bindingType - `reset` or `delete`
     * @param {object} $uploadTrigger - the file input (HTMLInputElement)
     * @param {number} index - the file's index in the input
     * @returns {void}
     *
     * @example
     * // a staged file's reset control, bound once the staging succeeded
     * bindUploadResetOrDeleteTrigger('reset', $input, 0); // binds #avatar-0-reset-trigger
     */
     var bindUploadResetOrDeleteTrigger = function(bindingType, $uploadTrigger, index) {

        // Binding upload reset or delete trigger
        // var $currentForm = $uploadTrigger.form;
        // for (let i = 0, len = $currentForm.length; )
        // trigger is by default you {input.id} + '-delete-trigger'
        // e.g.: <input type="file" id="my-upload" name="my-upload">
        // => <a href="/path/to/tmpfile/delete-action" id="my-upload-delete-trigger">Remove</a>
        // But you can use atrtibute `data-gina-form-upload-delete-trigger` to override it
        var uploadResetOrDeleteTriggerId = $uploadTrigger.id + '-' +index+ '-'+bindingType+'-trigger';
        var $uploadResetOrDeleteTrigger = document.getElementById(uploadResetOrDeleteTriggerId);
        if (!$uploadResetOrDeleteTrigger) {
            var customTriggerId = $uploadTrigger.getAttribute('data-gina-form-upload-'+ bindingType +'-trigger');
            if (customTriggerId) {
                uploadResetOrDeleteTriggerId = customTriggerId;
                $uploadResetOrDeleteTrigger = document.getElementById(uploadResetOrDeleteTriggerId);
            }
        }

        if (
            $uploadResetOrDeleteTrigger
            && typeof($uploadResetOrDeleteTrigger.isBinded) == 'undefined'
            ||
            $uploadResetOrDeleteTrigger
            && typeof($uploadResetOrDeleteTrigger.isBinded) != 'undefined'
            && !/true/i.test($uploadResetOrDeleteTrigger.isBinded)
        ) {
            addListener(gina, $uploadResetOrDeleteTrigger, 'click', function onUploadResetOrDeleteTriggerClick(e) {
                e.preventDefault();

                onUploadResetOrDelete($uploadTrigger, bindingType);
            });
            // #A11Y7/U5 — the generated control is an anchor carrying `role="button"`,
            // and a button MUST activate on Space; an anchor natively answers Enter only,
            // so without this the role would advertise an interaction that does not work.
            // Anchors only: a real <button> already fires click on Space, and binding
            // this there would run the removal twice.
            if ( /^a$/i.test($uploadResetOrDeleteTrigger.tagName) ) {
                addListener(gina, $uploadResetOrDeleteTrigger, 'keydown', function onUploadResetOrDeleteTriggerKeydown(e) {
                    if ( e.key === ' ' || e.keyCode === 32 ) {
                        e.preventDefault(); // Space would otherwise scroll the page
                        onUploadResetOrDelete($uploadTrigger, bindingType);
                    }
                });
            }
            $uploadResetOrDeleteTrigger.isBinded = true;
        } else if ( !$uploadResetOrDeleteTrigger && ( bindingType != 'reset' || customTriggerId ) ) {
            // #B292 — the `else` also warned for a trigger found and already bound (a re-bind,
            // `$forms[id].reBind()`), and for a reset trigger missing under its default id, which
            // gina creates itself when the staging succeeds (onUpload). It warns now only when the
            // page had to provide the trigger: a delete trigger, or an id declared through
            // `data-gina-form-upload-<reset|delete>-trigger`.
            // was: } else {
            console.warn('[FormValidator::bindForm][upload]['+$uploadTrigger.id+'] : did not find `upload '+bindingType+' trigger`.\nPlease, make sure that your '+bindingType+' element ID is `'+ uploadResetOrDeleteTriggerId +'`, or add to your file input ('+ $uploadTrigger.id +') -> `data-gina-form-upload-'+bindingType+'-trigger="your-custom-id"` definition.');
        }
    }

    var checkUploadUrlActions = function($el, $errorContainer) {

        var checkAction = function($el, action, $errorContainer) {
            var defaultRoute = null;
            switch (action) {
                case 'data-gina-form-upload-action':
                    defaultRoute = 'upload-to-tmp-xml';
                    break;
                case 'data-gina-form-upload-reset-action':
                    defaultRoute = 'upload-delete-from-tmp-xml';
                    break;
            }
            var uploadActionUrl = $el.getAttribute(action);
            if (!uploadActionUrl || uploadActionUrl == '' ) {
                // #B149 — an action with NO framework default route is legitimately
                // optional at bind time. `data-gina-form-upload-delete-action` removes
                // an ALREADY-SAVED file, so its endpoint is app-specific — the injected
                // tmp routes cannot serve it and there is deliberately no default (see
                // the public file-uploads guide). Its real enforcement is lazy, at the
                // delete USE site (onUploadResetOrDelete throws when a delete actually
                // fires with no URL). So a missing no-default action is a single debug,
                // never the warn + error + $errorContainer write that used to paint a
                // spurious error on every (re)bind of a working upload-only input.
                if (!defaultRoute) {
                    console.debug('`'+ action +'` not declared for `'+ $el.id +'` (no framework default; optional until a delete is triggered).');
                    return;
                }
                var additionalErrorDetails = null;
                try {
                    uploadActionUrl = routing.getRoute(defaultRoute);
                } catch (err) {
                    additionalErrorDetails = err;
                }

                if (uploadActionUrl) {
                    console.info('Ignore previous warnings regarding upload. I have found a default `'+action+'` route: `'+ defaultRoute +'@'+ uploadActionUrl.bundle +'`');
                    // #B146 — write the attribute that was actually CHECKED (`action`),
                    // not a hardcoded staging attribute. The reset-fallback used to
                    // overwrite the staging action with the reset-default route URL, so
                    // a file input declaring only its staging action had it silently
                    // repointed at the delete route (the staging POST then hit delete).
                    $el.setAttribute(action, uploadActionUrl.toUrl());
                } else {
                    var errMsg = '`'+ action +'` needs to be defined to proceed for your `input[type=file]` with ID `'+ $el.id +'`\n'+ additionalErrorDetails +'\n';
                    if ($errorContainer) {
                        $errorContainer.innerHTML += errMsg.replace(/(\n|\r)/g, '<br>');
                    }
                    console.error(errMsg);
                }
            }
        }
        // checking upload-action
        checkAction($el, 'data-gina-form-upload-action', $errorContainer);
        // checking upload-reset-action
        checkAction($el, 'data-gina-form-upload-reset-action', $errorContainer);
        // checking upload-delete-action
        checkAction($el, 'data-gina-form-upload-delete-action', $errorContainer);
    }

    /**
     * refuseStagedSelection — refuses, at its `change`, a selection that a staged file input cannot
     * send or does not accept, before it counts as held (`pendingFiles`, the submit gate) and before
     * any request. Two checks, in this order:
     *  - #B1094: the input has no `data-gina-form-upload-action`, which the bind fills in from the
     *    `upload-to-tmp-xml` route when there is one (checkUploadUrlActions). Without it, the staging
     *    used to go ahead: the virtual form posted the file to `/null`, and the 404 failed the staging
     *    as if the server had refused it, while the selection counted as held until that answer. Every
     *    file is refused: `reason: 'action'`, the message `uploadNotSent`.
     *  - The client checks: a file whose type the input's `accept` excludes, or whose size is over its
     *    `data-gina-form-upload-max-size`, refuses the whole selection. `accept` is split on commas and
     *    each token trimmed and lowercased; a `.ext` token matches the end of the lowercased name, a
     *    `type/*` token the start of the lowercased type (a `*` type matches any file, one with no type
     *    included), any other `type/subtype` token the type exactly, so a file with no type matches an
     *    extension token or a `*` type only; a token of another shape (`jpg`, a token with parameters)
     *    is ignored with a dev warning, and an `accept` holding no valid token checks no type. The size
     *    attribute reads as the server reads `upload.maxFieldsSize`: a number with an optional `b`,
     *    `kb`/`k`, `mb`/`m` or `gb`/`g` (1024-based), a bare number meaning megabytes; `0` and an empty
     *    value set no limit, and a value that does not parse checks no size, with a dev warning. The
     *    type is checked first: a file refused for its type is not checked for its size. The message
     *    names the files of each reason,
     *    `uploadTypeRefused` then `uploadSizeRefused`; the result's `reason` is `'type'` when a file was
     *    refused for its type, else `'size'`, and `files` names every refused file. The server stays the
     *    authority: these checks only spare a request.
     *
     * A refusal sends nothing, and leaves as they were the files the input already holds (their
     * previews, their reset and delete links, their hidden fields) and a staging of its earlier
     * selection still in flight, which takes the input over if it succeeds. The message, one line per
     * reason (`%s` = the names, joined with `, `; each line translatable through `gina.config.a11y`),
     * is written as text into the input's error slot (`data-gina-form-upload-error`, default
     * `<id>-error`), one paragraph a line, and announced through the form's live region, its lines
     * joined with `. `; without a slot it is announced, and in dev mode a warning names the missing
     * element. The input's dropzone, when it has one, goes back to `idle`. In dev mode a console error
     * names the reason. The input is emptied once the current `change` dispatch is over, so the
     * listeners that run after this one still read the selection, and only while it still holds that
     * selection. Last, the input's `data-gina-form-upload-on-error` callback (by default
     * `onGenericXhrResponse`, the name the virtual form would register) runs as an
     * `.on('error.hform', …)` handler does, with `(event, result)`: `event` is a non-bubbling
     * `error.hform` event dispatched on the input, whose `detail` is `result`, `{ refused: true,
     * reason, files: [names], error: message, transportError: false }`. Called from a listener of that
     * event, a callback that throws is reported as any listener's error is, and the refusal is
     * complete by then. A refusal dispatches no `error.<id>` event: no virtual form carries the
     * selection it refuses.
     *
     * @inner
     * @private
     * @param {HTMLInputElement} $el - the staged file input whose `change` is being handled
     * @param {FileList} files - the selection the `change` carries, not empty
     * @returns {boolean} true when the selection is refused
     *
     * @example
     * // in the change listener, after its empty-selection return:
     * // if ( refuseStagedSelection($el, files) ) return;
     */
    var refuseStagedSelection = function($el, files) {
        var names = [];
        for (var n = 0, nLen = files.length; n < nLen; ++n) {
            names.push(files[n].name);
        }

        /**
         * Writes a refusal and delivers it, as refuseStagedSelection describes.
         *
         * @inner
         * @param {object} result - `{ refused, reason, files, error, transportError }`
         * @param {Array<string>} lines - the message, one line per reason
         * @param {string} why - the reason, for the dev console error
         * @returns {boolean} true
         */
        var decline = function(result, lines, why) {
            var errorId     = $el.getAttribute('data-gina-form-upload-error') || ( ($el.id) ? $el.id + '-error' : null )
                , $error    = ( errorId ) ? document.getElementById(errorId) : null
                , cbName    = $el.getAttribute('data-gina-form-upload-on-error') || 'onGenericXhrResponse'
            ;
            // as onUpload writes a staging error (#B727): text, never markup
            if ( $error ) {
                $error.textContent = '';
                for (var l = 0, lLen = lines.length; l < lLen; ++l) {
                    var _refusalP = document.createElement('p');
                    _refusalP.textContent = lines[l];
                    $error.appendChild(_refusalP);
                }
                fadeIn($error);
            } else if (envIsDev) {
                try { console.warn('[FormValidator] upload `#'+ $el.id +'`: no error element `#'+ errorId +'`; the refusal is announced, not shown'); } catch (warnErr) {}
            }
            if ( $el.form ) {
                announceA11yError($el.form, result.error);
            }
            updateUploadDropzoneState($el.getAttribute('data-gina-form-upload-dropzone') || null, 'idle');
            if (envIsDev) {
                try { console.error('[FormValidator] upload `#'+ $el.id +'`: '+ why); } catch (errLogErr) {}
            }
            // after this `change` dispatch, and only while the input still holds the refused selection
            setTimeout(function () {
                if ( $el.files === files ) {
                    $el.value = '';
                }
            }, 0);

            if ( /\((.*)\)/.test(cbName) ) {
                // #M21a — the function-call shape is not supported, as on the virtual form
                if (envIsDev) {
                    try { console.warn('[gina-form-event] function-call shape not supported on data-gina-form-upload-on-error: use a bare identifier and register the handler on window: '+ cbName); } catch (shapeErr) {}
                }
            } else if ( typeof(window[cbName]) == 'function' ) {
                var deliverRefusal = function(event) {
                    $el.removeEventListener('error.hform', deliverRefusal);
                    window[cbName](event, event.detail);
                };
                $el.addEventListener('error.hform', deliverRefusal);
                $el.dispatchEvent(new CustomEvent('error.hform', { detail: result, bubbles: false, cancelable: true }));
            }
            return true;
        };

        // #B1094 — nothing can be sent: every file is refused
        if ( !$el.getAttribute('data-gina-form-upload-action') ) {
            // a function replacer: a file name holding `$&` or `$1` is written as it is
            var notSent = a11yLabel('uploadNotSent').replace('%s', function () { return names.join(', '); });
            return decline({
                refused         : true,
                reason          : 'action',
                files           : names,
                error           : notSent,
                transportError  : false
            }, [notSent], 'no `data-gina-form-upload-action`, and no `upload-to-tmp-xml` route to fall back on: the selection was not sent');
        }

        // the client checks: the input's `accept`, then its `data-gina-form-upload-max-size`
        var tokens = [], badTokens = [], acceptParts = ( $el.getAttribute('accept') || '' ).split(',');
        for (var a = 0, aLen = acceptParts.length; a < aLen; ++a) {
            var _token = acceptParts[a].trim().toLowerCase();
            if ( _token == '' ) {
                continue;
            }
            if ( _token.charAt(0) == '.' || /^[^\/\s;,]+\/[^\/\s;,]+$/.test(_token) ) {
                tokens.push(_token);
            } else {
                badTokens.push(_token);
            }
        }
        if ( badTokens.length && envIsDev ) {
            try { console.warn('[FormValidator] upload `#'+ $el.id +'`: `accept` token(s) ignored, neither `.ext` nor `type/subtype`: '+ badTokens.join(', ')); } catch (tokenErr) {}
        }
        var maxBytes = null, maxRaw = $el.getAttribute('data-gina-form-upload-max-size');
        if ( maxRaw != null && maxRaw.trim() != '' ) {
            // the server's grammar for `upload.maxFieldsSize` (core/server.js, parseSize)
            var _max = maxRaw.trim().match(/^([0-9]*\.?[0-9]+)\s*(b|kb|k|mb|m|gb|g)?$/i);
            if ( _max ) {
                var _unit = ( _max[2] || 'mb' ).toLowerCase();
                maxBytes = parseFloat(_max[1]) * (
                    ( _unit == 'b' ) ? 1
                    : ( _unit == 'k' || _unit == 'kb' ) ? 1024
                    : ( _unit == 'g' || _unit == 'gb' ) ? 1024 * 1024 * 1024
                    : 1024 * 1024
                );
                // `0` sets no limit, as on the server
                if ( !(maxBytes > 0) ) {
                    maxBytes = null;
                }
            } else if (envIsDev) {
                try { console.warn('[FormValidator] upload `#'+ $el.id +'`: `data-gina-form-upload-max-size` value `'+ maxRaw +'` does not parse: no size is checked'); } catch (sizeErr) {}
            }
        }
        if ( !tokens.length && maxBytes === null ) {
            return false;
        }

        var typeRefused = [], sizeRefused = [];
        for (var f = 0, fLen = files.length; f < fLen; ++f) {
            var _name       = ( files[f].name || '' ).toLowerCase()
                , _type     = ( files[f].type || '' ).toLowerCase()
                , _accepted = ( tokens.length == 0 )
            ;
            for (var t = 0, tLen = tokens.length; t < tLen && !_accepted; ++t) {
                var _tok = tokens[t];
                if ( _tok.charAt(0) == '.' ) {
                    _accepted = ( _name.slice(-_tok.length) == _tok );
                } else if ( _tok.slice(-2) == '/*' ) {
                    // a `*` type reads « any file », a file with no type included: an author who writes it
                    // declares no restriction, and the HTML standard gives that token no meaning of its own
                    // was: _accepted = ( _tok == '*' + '/*' ) ? ( _type != '' ) : ( _type.indexOf(_tok.slice(0, -1)) == 0 );
                    _accepted = ( _tok == '*' + '/*' ) || ( _type.indexOf(_tok.slice(0, -1)) == 0 );
                } else {
                    _accepted = ( _type == _tok );
                }
            }
            if ( !_accepted ) {
                typeRefused.push(files[f].name);
            } else if ( maxBytes !== null && files[f].size > maxBytes ) {
                sizeRefused.push(files[f].name);
            }
        }
        if ( !typeRefused.length && !sizeRefused.length ) {
            return false;
        }

        var lines = [];
        if ( typeRefused.length ) {
            lines.push( a11yLabel('uploadTypeRefused').replace('%s', function () { return typeRefused.join(', '); }) );
        }
        if ( sizeRefused.length ) {
            lines.push( a11yLabel('uploadSizeRefused').replace('%s', function () { return sizeRefused.join(', '); }) );
        }
        return decline({
            refused         : true,
            reason          : ( typeRefused.length ) ? 'type' : 'size',
            files           : typeRefused.concat(sizeRefused),
            error           : lines.join('. '),
            transportError  : false
        }, lines, 'refused before staging, by '+ ( ( typeRefused.length ) ? '`accept`' + ( ( sizeRefused.length ) ? ' and ' : '' ) : '' ) + ( ( sizeRefused.length ) ? '`data-gina-form-upload-max-size`' : '' ) +': '+ typeRefused.concat(sizeRefused).join(', '));
    }

    /**
     * reBindForm
     * Allows form rebinding: it is like reseting validation
     *
     * Since #B585 the unbind half detaches exactly what the previous bind attached (by
     * reference, through the per-form ledger) and the bind half attaches it again, so a
     * reBind() never stacks a listener. Handlers registered through `.on()` — and the
     * declarative `data-gina-form-event-on-*` hooks — survive it; `destroy()` removes them.
     *
     * E.g.:
     * $validator
     *    .getFormById('my-form-id')
     *    .reBind();
     *
     * @param {string} [formId] - ignored when called as a handle method (`$forms[id].reBind()`)
     * @param {string|object} [rules] - a rule-set name (dot or slash path) or a rule object, applied
     *  whenever it is given (#B802: it used to apply only once some validation on the page had found
     *  an error). Without it, the form is re-bound with the rule set a no-rule bind resolves:
     *  `data-gina-form-rule`, then the form's id (#B879).
     * @param {callback} [cb]
     */
    var reBindForm = function(formId, rules, cb) {
        var $form   = null
            , _id   = null
        ;
        if (
            typeof(this.target) != 'undefined'
            && /FORM/i.test(this.target.tagName)
        ) {
            _id = formId = this.target.getAttribute('id')
        } else if ( /string/i.test(typeof(formId)) ) {
            _id = formId
        }

        if ( typeof(instance.$forms[_id]) != 'undefined') {
            $form = instance.$forms[_id];
        } else {
            throw new Error('form instance `'+ _id +'` not found');
        }

        // reset errors
        resetErrorsDisplay(_id);
        // Unbind form
        unbindForm($form.target);
        // Bind
        // #B802 — test the `rules` argument. `rule` named no variable in scope: it read a GLOBAL that
        // the validator leaked on its first validation error (#B880), so the rules handed in applied
        // only after such an error.
        // was: if ( typeof(rule) != 'undefined' )
        if ( typeof(rules) != 'undefined' ) {
            bindForm($form.target, rules);
        } else {
            bindForm($form.target);
        }

        if ( cb ) {
            return cb($form);
        }

        return $form;
    }

    /**
     * bindFormsInRegion
     *
     * #gh76 slice 2 — binds the forms of a freshly injected region through the SAME gate
     * the boot scan applies (#B549): a form is bound only when the markup opts it in (a
     * `data-gina-form-*` attribute, an id naming a registered rule, or a `gina-upload-*`
     * id); a bare form keeps its native submit, exactly as on the initial page. Called by
     * the shared `bindRegion()` DOM helper for fragment navigation and form-answer swaps,
     * so swapped content follows the contract the guide states instead of re-entering
     * the pre-#B549 bind-everything shape.
     *
     * An id-less opted-in form is minted an id, as at boot. A registry entry whose
     * element is no longer the one in the region (a same-id replacement) is destroyed
     * first, so `validateFormById` binds the NEW element instead of returning the stale
     * entry. A form already bound to this very element is left alone.
     *
     * @param {HTMLElement} $root - the injected region
     * @param {object} [options]
     * @param {string|null} [options.deferFormId] - a form id to skip: the submitting form
     *      of a swap that replaced it keeps its listeners until the swap's own events are
     *      delivered, and is (re)bound by the caller afterwards
     *
     * @returns {number} the number of forms bound
     *
     * @example
     * $region.innerHTML = fragment;
     * gina.validator.bindRegion($region); // => 1
     */
    // NOTE: deliberately NOT named `bindRegion`. `var` hoists over the whole module,
    // so a local of that name shadows utils/dom's shared `bindRegion()` policy for
    // every line of this file — which is how a swapped region's `<script src>` came
    // to be silently dropped (#gh76 slice 2): `applySwap` called the bare name and
    // got THIS forms-only binder. The PUBLISHED name stays `gina.validator.bindRegion`.
    var bindFormsInRegion = function($root, options) {
        var bound   = 0
            , $v    = ( this && typeof(this.$forms) != 'undefined' ) ? this : instance
            , $forms = null
            , $f    = null
            , _id   = null
            , existing = null
            , deferId = ( options && options.deferFormId ) ? options.deferFormId : null
        ;
        if ( !$root || typeof($root.getElementsByTagName) != 'function' ) {
            return bound;
        }
        // a static copy: binding mutates nothing structural, but a live collection is
        // the wrong thing to iterate while ids are minted
        $forms = Array.prototype.slice.call($root.getElementsByTagName('form'));
        for (var f = 0, fLen = $forms.length; f < fLen; ++f) {
            $f = $forms[f];
            if ( !isFormOptedIn($f, local.rules) ) continue;

            _id = $f.getAttribute('id') || 'form.' + uuid();
            if ( _id !== $f.getAttribute('id') ) {
                $f.setAttribute('id', _id);
            }
            if ( deferId && _id === deferId ) continue;

            existing = instance.$forms[_id];
            if ( existing && existing.target === $f ) continue; // already bound to this element

            if ( existing && existing.target && existing.target !== $f ) {
                // the region replaced a same-id form: retire the stale entry so the new
                // element binds (validateFormById returns an existing entry untouched)
                try {
                    destroy(_id);
                } catch (staleErr) {
                    // one stale entry must never abort the binding of the others — a form
                    // holding a detached virtual upload input throws inside unbindForm
                    if ( typeof(console) != 'undefined' && console.warn ) {
                        console.warn('[gina][validator] bindRegion: could not retire stale form `' + _id + '`: ' + (staleErr.message || staleErr));
                    }
                    delete instance.$forms[_id];
                }
            }

            validateFormById.call($v, _id);
            bound++;
        }
        return bound;
    }

    /**
     * unbindForm
     *
     * Detaches what the form's current binding attached and marks the record unbound. Since
     * #B585 this is the exact inverse of `bindForm`: the per-form ledger (`$form.boundListeners`)
     * and the reassociated-control side-table are drained by reference, the registry keys the
     * binding wrote are released, the live-check registration flags and gina's own `readonly` mark
     * on a Safari `autocomplete="off"` field are cleared (#B1068), and the submit
     * trigger's marks (`data-gina-form-submit-trigger-for`, the `__ginaSubmitBoundFor` expando)
     * are released with the record's `submitTrigger` claim, so the next bind — on this record,
     * or on a fresh same-id record after `destroy()` — claims and binds the trigger again.
     * Handlers registered through `.on()` (the declarative `data-gina-form-event-on-*` hooks
     * included) are left in place — they belong to the form, and `destroy()` removes them.
     *
     * @param {object} [$target] - the `<form>` element, or the form record (`$forms[id]`). Omitted
     *  when called as a handle method (`$forms[id].unbind()`): the handle's own form is unbound
     *  (#B881: that call threw before 0.7.5).
     *
     * @returns {object} $form - the record, `binded` false
     *
     * @example
     * gina.validator.$forms['signup'].unbind();
     * gina.validator.$forms['signup'].bind(); // attaches everything again, once
     */
    var unbindForm = function($target) {
        var $form   = null
            , _id   = null
        ;

        // #B881 — called as a handle method with no argument (`$forms[id].unbind()`), unbind the
        // handle's own form, as bindForm and reBindForm do. It read `$target.getAttribute` on
        // undefined and threw « could not unbind form `undefined` ».
        if (
            typeof($target) == 'undefined'
            && this
            && typeof(this.target) != 'undefined'
            && this.target
            && /FORM/i.test(this.target.tagName)
        ) {
            $target = this.target;
        }

        try {
            if ( $target.getAttribute && $target.getAttribute('id') ) {
                _id = $target.getAttribute('id');
                if ( typeof(instance.$forms[_id]) != 'undefined')
                    $form = instance.$forms[_id];
                else
                    throw new Error('form instance `'+ _id +'` not found');

            } else if ( typeof($target.target) != 'undefined' ) {
                $form = $target;
                _id = ( $target.getAttribute && $target.getAttribute('id') ) ? $form.getAttribute('id') : $form.id;
            } else {
                // #B881 — no `err` exists in this branch: the old message raised a ReferenceError
                // that the catch below rewrapped.
                // was: throw new Error('Validator::unbindForm($target): `$target` must be a DOM element\n'+err.stack )
                throw new Error('Validator::unbindForm($target): `$target` must be a DOM element')
            }
        } catch(err) {
            throw new Error('Validator::unbindForm($target) could not unbind form `'+ $target +'`\n'+err.stack )
        }

        // No need to unbind if not binded
        if ( typeof($form) != 'undefined' && !$form.binded) {
            return $form
        }

        // #B585 — detach exactly what bindForm attached, by reference. The ledger holds every
        // form-level proxy, the validate/reset/submit listeners, the live-check, autocomplete,
        // select, file, checkbox and radio handlers and the submit trigger's own listeners.
        // Handlers a consumer registered through `.on()` — the declarative `.hform` hooks
        // included, registered the same way at send time — belong to the form, not to one
        // binding: they stay attached across a reBind(); destroy() removes them.
        if ( Array.isArray($form.boundListeners) ) {
            for (let i = 0, len = $form.boundListeners.length; i < len; i++) {
                let entry = $form.boundListeners[i];
                if ( !entry || !entry.el || typeof(entry.fn) != 'function' ) continue;
                let evts = ( Array.isArray(entry.evt) ) ? entry.evt : [ entry.evt ];
                let eId  = ( typeof(entry.el.id) != 'undefined' && typeof(entry.el.id) != 'object' ) ? entry.el.id : ( entry.el.getAttribute ? entry.el.getAttribute('id') : null );
                for (let e = 0, eLen = evts.length; e < eLen; e++) {
                    if ( entry.el.removeEventListener ) {
                        entry.el.removeEventListener(evts[e], entry.fn, false);
                    } else if ( entry.el.detachEvent ) {
                        entry.el.detachEvent('on' + evts[e], entry.fn);
                    }
                    // release the registry key this binding wrote: `gina.events` maps a NAME to the
                    // id of the LAST element that registered it, so a bare native name another
                    // element wrote last is left to that element
                    if ( typeof(gina.events[evts[e]]) != 'undefined' && gina.events[evts[e]] == eId ) {
                        delete gina.events[evts[e]];
                    }
                }
                // the submit trigger's marks: bindForm claims the trigger for the record and stamps
                // the element with `data-gina-form-submit-trigger-for` as a bind-once guard, and
                // bindSubmitEl stamps the `__ginaSubmitBoundFor` expando (#B294). Neither was
                // released, so a record bound again after destroy() — a NEW record, the element
                // still stamped — never claimed its trigger: its state was never updated and its
                // click was refused as gated (measured on the first cut of #B585, once the stale
                // listeners of the destroyed binding no longer answered the click). Released with
                // the record's claim below, so the next bind claims and binds the trigger exactly
                // as a first bind does.
                if ( entry.el.dataset && entry.el.dataset.ginaFormSubmitTriggerFor == _id ) {
                    delete entry.el.dataset.ginaFormSubmitTriggerFor;
                }
                if ( typeof(entry.el.__ginaSubmitBoundFor) != 'undefined' ) {
                    delete entry.el.__ginaSubmitBoundFor;
                }
            }
            $form.boundListeners = [];
        }
        if ( typeof($form.submitTrigger) != 'undefined' ) {
            delete $form.submitTrigger;
        }

        // the live-check registration flags (`registerForLiveChecking` is add-once per control),
        // so the next bind registers every owned control again — reassociated controls and
        // form-associated custom elements included, through the owner-aware `elements`
        var $owned = ( $form.target && $form.target.elements ) ? $form.target.elements : [];
        for (let i = 0, len = $owned.length; i < len; i++) {
            let ownedId = ( typeof($owned[i].id) == 'string' && $owned[i].id ) ? $owned[i].id : ( $owned[i].getAttribute ? $owned[i].getAttribute('id') : null );
            if ( ownedId && typeof(gina.events['registered.' + ownedId]) != 'undefined' ) {
                delete gina.events['registered.' + ownedId];
            }
            // #B1068 — gina's own `readonly` (autoCompleteReadonlyMark) goes with the binding: no
            // `focusin` listener is left to lift it. A `readonly` the page wrote stays.
            if ( $owned[i].getAttribute && $owned[i].getAttribute('readonly') == 'gina' ) {
                $owned[i].removeAttribute('readonly');
            }
        }

        // [HTML5 form-reassociation support] Drain per-control listeners attached to
        // reassociated controls during bindForm. The element-by-tagName loops above
        // walk $form.target's descendant tree only, so reassociated controls (which
        // live outside that subtree) are invisible to them. We hold a side-table of
        // {el, evt, fn} triples and remove each listener directly from its element.
        // Direct removeEventListener (not the gina removeListener helper) avoids
        // touching gina.events bookkeeping that the form-level proxies still rely on.
        if ( Array.isArray($form.reassociatedListeners) ) {
            for (let i = 0, len = $form.reassociatedListeners.length; i < len; i++) {
                let entry = $form.reassociatedListeners[i];
                if (entry && entry.el && entry.el.removeEventListener) {
                    entry.el.removeEventListener(entry.evt, entry.fn, false);
                } else if (entry && entry.el && entry.el.detachEvent) {
                    entry.el.detachEvent('on' + entry.evt, entry.fn);
                }
            }
            $form.reassociatedListeners = [];
        }

        // reset error display
        //resetErrorsDisplay($form);
        // or
        // $form.target.dataset.ginaFormIsResetting = true;
        // handleErrorsDisplay($form.target, {});
        // #B726 — a submit waiting for a staged upload belongs to the binding being torn down:
        // drop it, so that upload's settle never replays a submit on an unbound form
        $form.stagedUploadWait = null;
        $form.binded = false;

        return $form;
    }

    var checkForRuleAlias = function(formRules, $el) {
        var field = $el.name;
        var localRule = formRules[field] || null;
        if ( !localRule ) {
            // looking for regexp aliases from rules
            for (let _r in formRules) {
                if ( /^\//.test(_r) ) { // RegExp found
                    re      = _r.match(/\/(.*)\//).pop();
                    flags   = _r.replace('/'+ re +'/', '');
                    // fix escaping "[" & "]"
                    re      = re.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
                    re      = new RegExp(re, flags);
                    if ( re.test(field)  ) {
                        // create new entry
                        localRule = formRules[field] = formRules[_r];
                        break;
                    }
                }
            }
        }
    }

    /**
     * bindForm
     *
     * Binds a form record: resolves its rule set, wires the live check, the submit trigger and
     * the form-level listeners, then runs the bind-time silent validation.
     *
     * The rule set comes from, in order: the `customRule` the caller passes (a rule object, or the
     * name of a known rule set); else the form's `data-gina-form-rule`, when it names a known rule
     * set (#B879 — how `reBind()`, `.bind()` and `getFormById()` re-bind a form whose id names no
     * rule set); else the form's id, `-` and `/` read as `.`. A form matching none of them is
     * bound with an empty rule set.
     *
     * The record's rules are its own copy of the resolved set (#B931): what this binding and the
     * form's checks write into them — `exclude` on its grouped fields, `isBoolean` on a boolean
     * checkbox, a RegExp key's alias — never reaches another form bound to the same rule set.
     *
     * @param {object} [$target] - DOM element
     * @param {object|string} [customRule] - a rule object, or the name of a known rule set
     *
     * @return {object} bindedForm
     * */
    /**
     * Tells whether a checkbox posts a boolean derived from its live `.checked`
     * state (#49). A checkbox is boolean-classified when it carries no `value`
     * attribute (the DOM then defaults `.value` to `on`), when its value reads
     * `true` or `false` (the framework's change-time mirror maintains those), or
     * when a validation rule declares `isBoolean` for the field. A checkbox that
     * is NOT boolean-classified is value-carrying: its `value` is the submitted
     * payload and must never be coerced to a boolean.
     *
     * @inner
     * @param {object} $el - Checkbox element
     * @param {object} [rule] - Validation rule object declared for the field
     *
     * @returns {boolean} isBooleanCheckbox
     */
    var isBooleanCheckbox = function($el, rule) {
        return (
            $el.getAttribute('value') === null
            || /^(true|false)$/.test($el.value)
            || typeof(rule) != 'undefined' && rule && typeof(rule.isBoolean) != 'undefined'
        ) ? true : false;
    }

    /**
     * Legacy opt-in (#49 — deprecated, transitional): when the form carries
     * `data-gina-form-checkbox-value-as-state="true"`, a checkbox's `value`
     * attribute keeps deciding its initial checked state like it did before
     * the fix. Default is the HTML-spec behavior: only the `checked`
     * attribute decides the initial state.
     *
     * @inner
     * @param {object} $form - Form object (`instance.$forms[id]` shape)
     *
     * @returns {boolean} isCheckboxValueAsState
     */
    var isCheckboxValueAsState = function($form) {
        return /^true$/i.test($form.target.dataset.ginaFormCheckboxValueAsState) ? true : false;
    }

    /**
     * #B125: tells whether the form EXPLICITLY declares the checkbox state
     * model via `data-gina-form-checkbox-value-as-state` — any value counts:
     * "true" is the legacy opt-in, anything else (canonically "false")
     * declares the spec model. The #49 migration warns only fire when the
     * attribute is entirely absent: an author who declares the model has
     * already read it, so the migration aid has nothing left to teach — and
     * the payload-only shape (`value="true"` with no `checked`, intended
     * unticked) is legitimate post-#49 markup that is byte-identical to
     * pre-#49 markup at the attribute level, so the declaration is the only
     * intent signal available.
     *
     * @inner
     * @param {object} $form - Form object (`instance.$forms[id]` shape)
     *
     * @returns {boolean} isCheckboxStateModelDeclared
     */
    var isCheckboxStateModelDeclared = function($form) {
        return ( typeof($form.target.dataset.ginaFormCheckboxValueAsState) != 'undefined' ) ? true : false;
    }
    // one warn per field id per page load (migration aid, #49)
    var checkboxValueStateWarned = {};

    var bindForm = function($target, customRule) {

        var $form   = null
            , _id   = null
            , rules = ( typeof(local.rules.count() > 0 ) ) ? local.rules : instance.rules
        ;

        if (
            typeof($target) == 'undefined'
            && typeof(this.target) != 'undefined'
            && /FORM/i.test(this.target.tagName)
            ||
            !/object/i.test( typeof($target) )
        ) {
            _id = this.target.id || this.target.getAttribute('id');
        } else if ( /string/i.test(typeof($target)) ) {
            _id = $target
        } else {
            _id = $target.getAttribute('id')
        }

        try {
            if ( typeof(instance.$forms[_id]) != 'undefined') {
                $form = instance.$forms[_id];
                if ( typeof($form.target) == 'undefined' ) {
                    throw new Error('Validator::bindForm($target, customRule): `$target` must be a DOM element\n');
                }
                $target = $form.target;
            } else {
                throw new Error('form instance `'+ _id +'` not found');
            }
        } catch(err) {
            throw new Error('Validator::bindForm($target, customRule) could not bind form `'+ $target +'`\n'+err.stack );
        }

        // #A11Y2 — stand the polite live region up HERE, at bind time, rather than lazily on the
        // first error. Creating and populating it in one tick reaches assistive tech as a single
        // mutation batch that is commonly never spoken, so the first announcement per form used to
        // be the one most likely lost. Every registration path funnels through bindForm, so this
        // one call covers them all. Announcing stays announceA11yError's job; this only creates.
        ensureA11yLiveRegion($target);

        // console.debug('binding for: '+ _id);
        var withRules = false, rule = null, evt = '', proceed = null;

        // #B879 — a bind given no rule resolves it as the first bind does: the form's
        // `data-gina-form-rule` first, when it names a known rule set, then the form's id (the
        // branch below). By the id alone, a re-bind — `reBind()`, `.bind()`, or `getFormById()` on
        // an unbound form — gave a form whose id names no rule set an empty rule set: no field was
        // live-checked and the submit trigger kept the gated mark of the previous bind.
        if ( typeof(customRule) == 'undefined' && $target.getAttribute('data-gina-form-rule') ) {
            var attrRule = $target.getAttribute('data-gina-form-rule').replace(/\-|\//g, '.');
            if ( typeof(rules[attrRule]) != 'undefined' ) {
                customRule = attrRule;
            }
        }

        if (
            typeof(customRule) != 'undefined'
            ||
            typeof(_id) == 'string'
                && typeof(rules[_id.replace(/\-|\//g, '.')]) != 'undefined'
        ) {
            withRules = true;

            if ( customRule && typeof(customRule) == 'object' ) {
                rule = customRule
            } else if (
                customRule
                && typeof(customRule) == 'string'
                && typeof(rules[customRule.replace(/\-|\//g, '.')]) != 'undefined'
            ) {
                rule = getRuleObjByName(customRule.replace(/\-|\//g, '.'))
            } else {
                rule = getRuleObjByName(_id.replace(/\-|\//g, '.'))
            }

            // #B931 — the record holds its OWN copy of the rule set. `rule` is a shared object
            // whichever way it came: `getRuleObjByName` caches the object it builds and returns
            // it to every caller, and the boot scan passes `instance.rules[name]`, which `init`
            // chains from one form to the next through `merge`. What this binding and the form's
            // own checks write into the rules — `exclude` on its grouped fields (below and in
            // the group handlers), the collector's `isBoolean` on a boolean checkbox, a RegExp
            // key's alias — is this form's state, derived from its own markup; shared, it
            // reached every form bound to the same rule set: a form posted without a ticked
            // value-carrying checkbox because another form's hidden field of that name had been
            // excluded first, or posted a boolean in place of a value. The submit and click
            // passes read the record's copy too.
            // was: $form.rules = rule;
            $form.rules = JSON.clone(rule);
            // where validateFormById set the singular `rule`, it keeps naming the form's own
            // rules object, as it did
            if ( typeof($form.rule) != 'undefined' ) {
                $form.rule = $form.rules;
            }
            if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                // update toolbar
                if (!gina.forms.rules)
                    gina.forms.rules = {};

                objCallback = {
                    id      : _id,
                    rules  : $form.rules
                };

                window.ginaToolbar.update('forms', objCallback);
            }
        } else { // form without any rule binded
            $form.rules = {}
        }

        // Live check by default - data-gina-form-live-check-enabled
        if (
            typeof($form.target.dataset.ginaFormLiveCheckEnabled) == 'undefined'
            && $form.rules.count() > 0
        ) {
            $form.target.dataset.ginaFormLiveCheckEnabled = true;
        } else if( typeof($form.target.dataset.ginaFormLiveCheckEnabled) != 'undefined' ) {
            $form.target.dataset.ginaFormLiveCheckEnabled = ( /^true$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) ) ? true : false;
        } else {
            $form.target.dataset.ginaFormLiveCheckEnabled = false;
        }

        // form fields collection
        if (!$form.fieldsSet)
            $form.fieldsSet = {};

        // Side-table for per-control listeners attached on form-reassociated controls
        // (controls whose form="X" attribute points at $target but which live OUTSIDE
        // $target's DOM subtree). Drained by unbindForm.
        if (!Array.isArray($form.reassociatedListeners))
            $form.reassociatedListeners = [];

        // #B585 — the ledger of every listener THIS binding attaches, drained by reference in
        // unbindForm (the side-table above is its older sibling for out-of-tree controls)
        if (!Array.isArray($form.boundListeners))
            $form.boundListeners = [];

        // Helper: collect controls owned by $form, including HTML5 form-reassociated
        // controls (those carrying `form="X"` outside the form's DOM subtree). Walks
        // $form.elements (HTMLFormControlsCollection — owner-aware) for the primary set,
        // then a secondary in-tree sweep filtered by `.form === $form` to catch elements
        // HTMLFormControlsCollection skips (type=image, nameless+idless). The `.form`
        // filter also excludes in-tree descendants whose `form="..."` points at a different
        // form (parent-form contamination guard).
        var getOwnedElements = function($form, tag) {
            // #B333 — dedup by NODE IDENTITY, not by id. The old `seen` table was
            // id-keyed, so an ID-LESS control already collected from `$form.elements`
            // was pushed a second time by the in-tree sweep (`!$el.id` passed the old
            // condition unconditionally). For an id-less `<button type=submit>` —
            // gina auto-assigns its id only later, in the submit-binding loop — the
            // double entry meant `bindSubmitEl` ran twice and every click executed
            // TWO full validate()+send() cycles. `arr.indexOf($el)` is an identity
            // test, so the same node can never enter twice regardless of id state.
            var arr  = []
                , tagUpper = tag.toUpperCase()
            ;
            for (let i = 0, len = $form.elements.length; i < len; i++) {
                let $el = $form.elements[i];
                if ($el.tagName === tagUpper) {
                    arr.push($el);
                }
            }
            var inTree = $form.getElementsByTagName(tag);
            for (let i = 0, len = inTree.length; i < len; i++) {
                let $el = inTree[i];
                // was: if ($el.form === $form && (!$el.id || !seen[$el.id])) {
                if ($el.form === $form && arr.indexOf($el) === -1) {
                    arr.push($el);
                }
            }
            return arr;
        };

        // Form-associated custom elements (FACEs). `form.elements` only contains
        // form-ASSOCIATED members, so the only hyphenated tagName it can hold is a
        // form-associated custom element (an unregistered / non-form-associated custom
        // element is an HTMLUnknownElement and never joins the collection). Widening the
        // bind coverage here — rather than in getOwnedElements' single-tag matcher — keeps
        // that helper unchanged for the native input/textarea/select/button paths.
        var getOwnedFaces = function($form) {
            var arr = [];
            for (let i = 0, len = $form.elements.length; i < len; i++) {
                let $el = $form.elements[i];
                if ( $el.tagName.indexOf('-') > -1 ) {
                    arr.push($el);
                }
            }
            return arr;
        };

        // binding form elements
        var type            = null
            , id            = null

            // a|links — DOM-tree only (anchor elements don't carry the HTMLFormControlsCollection
            // owner relationship; reassociated <a data-gina-form-submit> is not a documented pattern)
            , $a            = $target.getElementsByTagName('a')
            // input type: checkbox, radio, hidden, text, files, number, date ...
            , $inputs       = getOwnedElements($target, 'input')
            // textarea
            , $textareas    = getOwnedElements($target, 'textarea')
            // select
            , $select       = getOwnedElements($target, 'select')
            // form-associated custom elements (FACE)
            , $faces        = getOwnedFaces($target)
            , allFormGroupedElements = {}
            , allFormGroupNames = []
            , formElementGroup = {}
            , formElementGroupTmp = null
            , formElementGroupItems = {}
            // file upload
            , $htmlTarget = null
            , $progress = null
        ;

        var elId = null;

        // BO Binding a - not needed anymore since popin is binding link before binding child forms
        // for (let f = 0, len = $a.length; f < len; ++f) {
        //     let isPopinClick = false, hrefAttr = $a[f].getAttribute('href');
        //     if ( !hrefAttr || hrefAttr == '' ) {
        //         // Preventing popin auto to redirect to current/host page url
        //         $a[f].setAttribute('href', '#');
        //         isPopinClick = true;
        //     }
        //     elId = $a[f].getAttribute('id');
        //     if (!elId || elId == '') {
        //         elId = 'click.'; // by default
        //         if ( $target.isPopinContext ) {
        //             elId = ( isPopinClick ) ? 'popin.click.' : 'popin.link.';
        //         }
        //         elId += uuid();
        //         $a[f].setAttribute('id', elId)
        //     }
        // }
        // EO Binding a

        // BO Binding textarea
        for (let f = 0, len = $textareas.length; f < len; ++f) {
            checkForRuleAlias($form.rules, $textareas[f]);
            elId = $textareas[f].getAttribute('id');
            if (!elId || elId == '') {
                elId = 'textareas.' + uuid();
                $textareas[f].setAttribute('id', elId)
            }
            if (!$form.fieldsSet[ elId ]) {
                let defaultValue = $textareas[f].value || '';
                // // just in case
                // if (
                //     typeof($form.fieldsSet[elId]) != 'undefined'
                //     && typeof($form.fieldsSet[elId].defaultValue) != 'undefined'
                // ) {
                //     defaultValue = $form.fieldsSet[elId].defaultValue;
                // }
                $form.fieldsSet[elId] = {
                    id: elId,
                    name: $textareas[f].name || null,
                    value: $textareas[f].value || '',
                    defaultValue: defaultValue
                }
            }
            // Adding live check
            if (/^true$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) ) {
                registerForLiveChecking($form, $textareas[f]);
            }

        }
        // EO Binding textarea

        // BO Binding form-associated custom elements (FACE)
        // A FACE already participates in the form's control collection, so value
        // harvest, validation, serialization and error render (all name-keyed and
        // tag-agnostic) already cover it at submit. This loop adds the bind-layer
        // parity a native control gets: auto-id, dirty tracking (fieldsSet) and
        // live-check. The value-setter interception (setObserver) is deliberately
        // skipped for custom tags inside registerForLiveChecking — a FACE exposes its
        // own `.value` accessor and commits via a composed bubbling `change`.
        for (let f = 0, len = $faces.length; f < len; ++f) {
            // A FACE exposes its owning form + name via ElementInternals / the `name`
            // attribute — NOT the element-level `.form` / `.name` properties that native
            // controls reflect. The validator's live-check path reads `$el.form`,
            // `$el.name` and `event.target.form`, so surface them on the element for that
            // path (a FACE that already exposes them — e.g. via its own getters — is left
            // untouched). Without this, addLiveForInput/setObserver dereference an
            // undefined `$el.form` and the whole form scan throws.
            if ( typeof($faces[f].form) == 'undefined' || $faces[f].form == null ) {
                try { Object.defineProperty($faces[f], 'form', { value: $form.target, configurable: true, writable: true }); } catch (e) {}
            }
            if ( (typeof($faces[f].name) == 'undefined' || !$faces[f].name) && $faces[f].getAttribute('name') ) {
                try { Object.defineProperty($faces[f], 'name', { value: $faces[f].getAttribute('name'), configurable: true, writable: true }); } catch (e) {}
            }
            checkForRuleAlias($form.rules, $faces[f]);
            elId = $faces[f].getAttribute('id');
            if (!elId || elId == '') {
                elId = 'face.' + uuid();
                $faces[f].setAttribute('id', elId)
            }
            if (!$form.fieldsSet[ elId ]) {
                let defaultValue = $faces[f].value || '';
                $form.fieldsSet[elId] = {
                    id: elId,
                    name: $faces[f].getAttribute('name') || null,
                    value: $faces[f].value || '',
                    defaultValue: defaultValue
                }
            }
            // Adding live check
            if (/^true$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) ) {
                registerForLiveChecking($form, $faces[f]);
            }
        }
        // EO Binding form-associated custom elements (FACE)

        // BO Binding input
        for (let f = 0, len = $inputs.length; f < len; ++f) {
            checkForRuleAlias($form.rules, $inputs[f]);
            elId = $inputs[f].getAttribute('id');
            if (!elId || elId == '') {
                elId = 'input.' + uuid();
                $inputs[f].setAttribute('id', elId)
            }

            if (!$form.fieldsSet[ elId ]) {
                let defaultValue = $inputs[f].value;
                // just in case
                // if (
                //     typeof($form.fieldsSet[elId]) != 'undefined'
                //     && typeof($form.fieldsSet[elId].defaultValue) != 'undefined'
                // ) {
                //     defaultValue = $form.fieldsSet[elId].defaultValue;
                // }

                $form.fieldsSet[elId] = {
                    id: elId,
                    name: $inputs[f].name || null,
                    value: defaultValue || ( !/^(checkbox|radio)$/i.test($inputs[f].type) ) ? "" : $inputs[f].checked,
                    defaultValue: ( !/^(checkbox|radio)$/i.test($inputs[f].type) ) ? defaultValue : $inputs[f].checked
                }

                if ( /^(checkbox|radio)$/i.test($inputs[f].type) && typeof($form.fieldsSet[elId].defaultChecked) == 'undefined' ) {

                    // Read the IDL `defaultChecked` (which mirrors the HTML `checked`
                    // attribute) instead of the live `.checked`. For form-reassociated
                    // radios hit by Chromium's parse-time IDL/attribute desync — sister
                    // bug to the updateRadio reconciliation at commit 80dd89f9 — `.checked`
                    // reads FALSE at bind time despite the attribute being present, so
                    // caching from `.checked` would hold the wrong default and a subsequent
                    // form-reset would clear the originally-checked option.
                    // #49: the value-derived clause (a checkbox whose `value` reads
                    // true/on used to be treated as checked-by-default) is legacy
                    // behavior, now gated on the form's explicit opt-in.
                    $form.fieldsSet[elId].defaultChecked = (
                                                            $inputs[f].defaultChecked
                                                            ||
                                                            isCheckboxValueAsState($form)
                                                            && /^(true|on)$/.test(defaultValue)
                                                            && /^(checkbox)$/i.test($inputs[f].type)
                                                        ) ? true : false;

                    if (/^radio$/i.test($inputs[f].type) ) {
                        $form.fieldsSet[elId].value = $inputs[f].value;
                        $form.fieldsSet[elId].defaultValue = $inputs[f].value;
                    }

                    // Migration aid (#49): this markup used to be auto-ticked by its
                    // `value` — surface it once so the author adds `checked` or the
                    // legacy form opt-in.
                    if (
                        /^(checkbox)$/i.test($inputs[f].type)
                        && !isCheckboxValueAsState($form)
                        && !isCheckboxStateModelDeclared($form)
                        && !$inputs[f].hasAttribute('checked')
                        && /^(true|on)$/i.test($inputs[f].getAttribute('value'))
                        && !checkboxValueStateWarned[elId]
                    ) {
                        checkboxValueStateWarned[elId] = true;
                        console.warn('[ FormValidator ] checkbox `'+ elId +'`: `value` no longer implies the checked state; add the `checked` attribute if it must render ticked, or set `data-gina-form-checkbox-value-as-state="true"` on the form to restore the legacy behavior. If the unticked rendering is intended, remove the `value` attribute (a boolean checkbox posts its live checked state either way), or set `data-gina-form-checkbox-value-as-state="false"` on the form to declare the current model and silence migration warnings');
                    }

                    // Migration aid (#49) — the mirror direction: this markup used to be
                    // auto-UN-ticked by its `value` (the pre-fix init pass cleared a
                    // parser-checked box whose resolved value read false/empty) and now
                    // stays ticked. Membership mirrors the old resolution chain:
                    // `data-value` attribute, else `value` attribute, else the DOM
                    // `.value` — with the empty string mapping to false. Reads run
                    // before the checkbox init pass, so `.value` is parser-fresh here.
                    var legacyUntickValue = $inputs[f].getAttribute('data-value') || $inputs[f].getAttribute('value') || $inputs[f].value;
                    if (
                        /^(checkbox)$/i.test($inputs[f].type)
                        && !isCheckboxValueAsState($form)
                        && !isCheckboxStateModelDeclared($form)
                        && $inputs[f].hasAttribute('checked')
                        && ( legacyUntickValue === '' || /^false$/i.test(legacyUntickValue) )
                        && !checkboxValueStateWarned[elId]
                    ) {
                        checkboxValueStateWarned[elId] = true;
                        console.warn('[ FormValidator ] checkbox `'+ elId +'`: `value` no longer un-ticks a checked box; remove the `checked` attribute if it must render unticked, or set `data-gina-form-checkbox-value-as-state="true"` on the form to restore the legacy behavior. If the ticked rendering is intended, set `data-gina-form-checkbox-value-as-state="false"` on the form to declare the current model and silence migration warnings');
                    }
                }
            }

            // Adding live check
            if (/^true$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) ) {
                registerForLiveChecking($form, $inputs[f]);
            }

            formElementGroupTmp = $inputs[f].getAttribute('data-gina-form-element-group');
            if (formElementGroupTmp) {
                // recording group names
                if ( allFormGroupNames.indexOf(formElementGroupTmp) < 0 ) {
                    allFormGroupNames.push(formElementGroupTmp);
                }

                let _name = $inputs[f].getAttribute('name') || elId;
                if (_name === elId) {
                    $inputs[f].setAttribute('name', elId)
                }
                allFormGroupedElements[elId] = {
                    id      : elId,
                    name    : _name,
                    group   : formElementGroupTmp,
                    target  : $inputs[f]
                };
                formElementGroup[ $inputs[f].name ] = new RegExp('^'+formElementGroupTmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                // Attention, this means that all dependening field will be
                // ignored on validation, unless you write a rule that
                // will override this behavior or else your fields won't be submited
                // this behaviour only applies to Form Grouped Elements
                if (withRules) {
                    if ( typeof($form.rules[ $inputs[f].name ]) == 'undefined') {
                        $form.rules[ $inputs[f].name ] = {}
                    }
                    // By default exclude groups only if not required
                    // Those will be included if member of selected group
                    // See : handleGroupDependencies()
                    if (
                        typeof($form.rules[ $inputs[f].name ].isRequired) == 'undefined'
                        ||  !$form.rules[ $inputs[f].name ].isRequired
                    ) {
                        $form.rules[ $inputs[f].name ].exclude = true;
                    }
                }
            }
            // handling groups dependencies
            if ( formElementGroup.count() > 0 ) {
                var formElementGroupName = null, formElementGroupType = null, formElementIsIgnored = null;
                for ( var g in formElementGroup ) {
                    if ($inputs[f].name == g) continue;
                    // checkbox group init
                    formElementGroupName =  $inputs[f].getAttribute('data-gina-form-element-group') || null;
                    if ( formElementGroup[g].test($inputs[f].name) ) {
                        $inputs[f].disabled = true; // by default
                        if ( typeof(formElementGroupItems[ g ]) == 'undefined' ) {
                            formElementGroupItems[ g ] = {}
                        }
                        formElementGroupItems[ g ][ $inputs[f].name ] = $inputs[f];
                    }

                }
            }
            // Binding upload file
            // todo : data-gina-file-autosend="false" when false, don't trigger the sending to the backend
            // todo : progress bar
            // todo : on('success') -> preview
            if ( /^file$/i.test($inputs[f].type) ) {
                // Binding upload trigger
                // trigger is by default you {input.id} + '-trigger'
                // e.g.: <input type="file" id="my-upload" name="my-upload">
                // => <button type="button" id="my-upload-trigger">Choose a file</button>
                // But you can use atrtibute `data-gina-form-upload-trigger` to override it
                var uploadTriggerId = $inputs[f].getAttribute('data-gina-form-upload-trigger');
                if (!uploadTriggerId)
                    uploadTriggerId = $inputs[f].id;

                var $upload             = null
                    , $uploadTrigger    = null
                ;
                // `$htmlTarget` cannot be used if you need to add a listner on the searched element
                $htmlTarget = new DOMParser().parseFromString($target.innerHTML, 'text/html');
                if (uploadTriggerId) {
                    $uploadTrigger = document.getElementById(uploadTriggerId);
                    //$uploadTrigger = $htmlTarget.getElementById(uploadTriggerId);
                }
                var $errorContainer = document.getElementById($inputs[f].id + '-error');
                checkUploadUrlActions($inputs[f], $errorContainer );

                // check default UploadResetOrDeleteTrigger state
                // required to bind delete - look for all delete triggers
                // $deleteTriggers = [];
                // bindUploadResetOrDeleteTrigger(bindingType, $uploadTrigger, index);
                // eg.: document-files-0-preview; if $inputs[f].id === `document-files-0`
                var $previewContainer = $htmlTarget.getElementById(uploadTriggerId + '-preview');
                if (
                    $previewContainer
                    && $uploadTrigger
                    && !/none/i.test(window.getComputedStyle($previewContainer).display)
                    // for safety
                    && !/none/i.test($previewContainer.parentElement.style.display)
                    // #B990 — a re-bind (`reBind()`, `.bind()`, a bind after `destroy()`) while the input
                    // showed files it had staged read their previews as saved files: an image became a
                    // saved entry and warned about a delete link the page never had, and a file shown
                    // without an image left no entry, so its reset did nothing and the form saved the
                    // file. The input's entries stand while its staged files are on the page.
                    && !hasLiveStagedFiles($uploadTrigger)
                ) {

                    var $deleteLink = null, index = 0, bindingType = 'delete';
                    console.debug('preview is visible ...');
                    $uploadTrigger.customFiles = [];
                    $uploadTrigger.form = $target;
                    // #B859 — the stored files are the container's FILE nodes (see getUploadFileNodes):
                    // an <img> (its file named by its src's last segment, as before) — also inside the
                    // <li> of a `<ul>` container — or a node the page marks with
                    // `data-upload-original-filename` for a file it shows without an image (the
                    // attribute names the file). Only the container's direct <img> children counted,
                    // so the delete link of a file shown without an image was bound to nothing; the
                    // `<ul>` branch that stood here never ran (it read the `length` of an element).
                    var $els = getUploadFileNodes($previewContainer), deleteLinkId = null;
                    for (let i = 0, len = $els.length; i < len; i++) {
                        let $img = $els[i];
                        deleteLinkId = uploadTriggerId + '-'+index+'-delete-trigger';
                        let file = $img.getAttribute('data-upload-original-filename') || ( ($img.src) ? $img.src.substring($img.src.lastIndexOf('/')+1) : '' );
                        $uploadTrigger.customFiles.push({
                            name: file,
                            deleteLinkId: deleteLinkId
                        });
                        // bind reset trigger
                        bindUploadResetOrDeleteTrigger(bindingType, $uploadTrigger, index);

                        index++;
                    }
                }

                // binding upload trigger
                // if ( $uploadTrigger ) {
                //     $uploadTrigger.setAttribute('data-gina-form-upload-target', $inputs[f].id);
                //     addListener(gina, $uploadTrigger, 'click', function(event) {
                //         event.preventDefault();
                //         var $el     = event.target;

                //         var fileElemId  = $el.getAttribute('data-gina-form-upload-target') || null;
                //         if (fileElemId)
                //             $upload = document.getElementById(fileElemId);

                //         if ($upload) {
                //             removeListener(gina, $upload, 'click');
                //             $upload.value = '';// force reset : != multiple
                //             triggerEvent(gina, $upload, 'click', event.detail);
                //         }
                //     });
                // }

                // #R8 slice 2 — drag-and-drop: bind the (optional) declarative
                // dropzone at form-bind time — a drop can be the FIRST
                // interaction, no picker click required
                bindUploadDropzone($inputs[f]);

                // binding file element == $upload
                // setTimeout(() => {
                //     removeListner(gina, $inputs[f], 'change');
                // }, 0);
                $form.boundListeners.push({ el: $inputs[f], evt: 'change', fn:
                addListener(gina, $inputs[f], 'change', function(event) {
                    event.preventDefault();
                    var $el     = event.currentTarget;
                    // [0] is for a single file, when multiple == false
                    //var files = Array.from($el.files);
                    var files = $el.files;
                    // #B959 — a change that carries no file (an emptied selection) leaves the input as it
                    // was. The input's records (the entries its reset and delete links act on, and the
                    // #B150 record) used to be written before this return, so the entries were emptied
                    // and every reset or delete link of the input was left bound to nothing: a click
                    // sent no request, removed nothing and logged the zero-match warning, while the
                    // files' previews and hidden fields stayed in the form.
                    // was: the return stood after the two assignments that #B960 removed from here
                    if (!files.length ) return false;
                    // #B1094 — a selection the input cannot send (it has no `data-gina-form-upload-action`)
                    // is refused here, before it counts as held and before any request: its staging used
                    // to be posted to `/null` (see refuseStagedSelection). A bare `return`: nothing reads
                    // this listener's value (addEventListener), and two returns of the same value are
                    // minified into one test, which the #B959 dist pin on the return above reads.
                    if ( refuseStagedSelection($el, files) ) return;
                    // #B960 — the selection waits on the input until its staging settles: a success takes
                    // the input over (its entries, the replaced entries' delete links and the form's
                    // hidden fields, see onUpload), a failure drops it. They were written here, before
                    // the answer: a failed staging left the reset and delete links of the files the page
                    // still showed bound to the files it had dropped, its empty fields were posted with
                    // the form, and a reset made while the staging was on the wire took the new file's
                    // fields out of the form before the answer filled them.
                    // was: var _replacedStoredFiles = ($el.customFiles || []).filter(function (entry) { return entry && entry.deleteLinkId; });
                    // was: $el._replacedStoredFiles = ( $el._replacedStoredFiles || [] ).concat(_replacedStoredFiles);
                    // was: $el.customFiles = Array.from(files);
                    $el.pendingFiles = Array.from(files);
                    // #B1058 — the file now staging counts for a rule of the input: the gate follows it
                    resyncStagedUploadGate($el);




                    // $progress = $($(this).parent().find('.progress'));
                    var url             = $el.getAttribute('data-gina-form-upload-action');
                    var name            = $el.getAttribute('name');
                    var fileId          = name;
                    // #B732 — the virtual form id must be unique per form. A bracketed name
                    // already carries the form id (once per `]`), but a bracket-less one
                    // (`doc`) gave `gina-upload-doc` in EVERY form, so two forms with
                    // same-named staged inputs shared one virtual form: the second form's
                    // upload filled the first form's hidden fields and left its own empty.
                    // was: var uploadFormId    = 'gina-upload-' + name.replace(/\[/g, '-').replace(/\]/g, '-' + $form.id);
                    var uploadFormId    = 'gina-upload-' + name.replace(/\[/g, '-').replace(/\]/g, '-' + $form.id) + ( (/\]/.test(name)) ? '' : '-' + $form.id );
                    $el.setAttribute('data-gina-form-virtual', uploadFormId);
                    var eventOnSuccess  = $el.getAttribute('data-gina-form-upload-on-success');
                    var eventOnError    = $el.getAttribute('data-gina-form-upload-on-error');
                    var eventOnProgress = $el.getAttribute('data-gina-form-upload-on-progress'); // #R8
                    // #B731 — the error slot is an attribute of THIS file input (default
                    // `<id>-error`), read once. It was recomputed for every <input> of the real
                    // form and kept the last one's, so a custom slot was honoured only when the
                    // file input was the form's last input.
                    // was: var errorField    = null;
                    var errorField    = $el.getAttribute('data-gina-form-upload-error') || ( ($el.id) ? $el.id + '-error' : null );
                    // #B572 — which popin, if any, this upload belongs to is decided by
                    // CONTAINMENT (the popin the real form is inside), captured ONCE per
                    // selection and read by every site below — never by "some popin is open"
                    // (`isPopinContext()`), which placed a PAGE form's virtual upload form, its
                    // preview lookups and its staging request inside whatever popin happened
                    // to be open, where the staged metadata never reached the form. The same
                    // capture the submit path makes into `sendCtx.popin`; `$el.form` is the
                    // consumer's real form (the file input is never moved into the virtual one).
                    var $ownerPopin = (
                        typeof(gina.popin) != 'undefined'
                        && gina.popin
                        && typeof(gina.popin.getPopinContaining) == 'function'
                    ) ? gina.popin.getPopinContaining($el.form || $el) : null;
                    warnIfOldRulePlacedUpload($ownerPopin, $el.form, $el);

                    if (files.length > 0) {

                        // create form if not exists
                        var $uploadForm = null;
                        if ( $ownerPopin ) {
                            // the popin CONTAINING the real form (#B572) — its element is where
                            // the virtual form lives and is torn down with it
                            $ownerPopin.$target = new DOMParser().parseFromString($ownerPopin.target.outerHTML, 'text/html');
                            // binding to DOM
                            $ownerPopin.$target.getElementById($ownerPopin.id).innerHTML = document.getElementById($ownerPopin.id).innerHTML;

                            $uploadForm = $ownerPopin.$target.getElementById(uploadFormId);
                        } else {
                            $uploadForm = document.getElementById(uploadFormId);
                        }

                        if ( !$uploadForm ) {
                            // #B733 — `getFormById()` returns the validator RECORD, not the form
                            // element, and every line below treats `$uploadForm` as the element
                            // (`setAttribute`, `appendChild`). A record is still registered here
                            // when an earlier selection's virtual form has left the document: a
                            // popin close wipes the content but nothing destroys that record, so
                            // after a reopen the next selection threw and sent nothing. A record's
                            // element is reused only while it is in the document; a detached one
                            // is destroyed (its own `destroy()` removes its listeners and their
                            // registry entries, so the new form binds afresh) and a new form is built.
                            // was:
                            // try {
                            //     $uploadForm = getFormById(uploadFormId) || null;
                            // } catch (noExistingFormErr) {
                            //     // do nothing
                            // }
                            var $knownUpload = instance.$forms[uploadFormId] || null;
                            if ( $knownUpload && $knownUpload.target && $knownUpload.target.isConnected ) {
                                $uploadForm = $knownUpload.target;
                            } else if ( $knownUpload ) {
                                try {
                                    $knownUpload.destroy();
                                } catch (staleUploadErr) {
                                    // a record that cannot unbind must still never be reused
                                }
                                delete instance.$forms[uploadFormId];
                            }

                            if (!$uploadForm) {
                                $uploadForm = ($ownerPopin)
                                            ? $ownerPopin.$target.createElement('form')
                                            : document.createElement('form');
                            }


                            // adding form attributes
                            $uploadForm.id       = uploadFormId;
                            // setAttribute() not needed ?
                            //$uploadForm.setAttribute('id', uploadFormId);
                            $uploadForm.action   = url;
                            $uploadForm.enctype  = 'multipart/form-data';
                            $uploadForm.method   = 'POST';



                            if ( typeof($el.form) != 'undefined' ) {

                                // adding virtual fields
                                // #B960 — the prefix rule (#B862) is read where the fields are built, in onUpload
                                // was: var fieldPrefix = getUploadFieldPrefix($el);
                                var fieldId     = $el.id || $el.getAttribute('id');

                                var hasPreviewContainer = false;
                                // #R8 — upload-progress indicator target: stored as a STRING id
                                // (errorField's convention — resolved to an element at update
                                // time), unlike previewContainer below which stores the element
                                var progressContainer   = $el.getAttribute('data-gina-form-upload-progress') || ( (fieldId) ? fieldId + '-progress' : null );
                                // #R8 slice 2 - dropzone target: EXPLICIT id only, deliberately
                                // no default id (see bindUploadDropzone)
                                var dropzoneContainer   = $el.getAttribute('data-gina-form-upload-dropzone') || null;
                                var previewContainer    = $el.getAttribute('data-gina-form-upload-preview') || fieldId + '-preview';
                                previewContainer        = ($ownerPopin)
                                                        ? $ownerPopin.$target.getElementById(previewContainer)
                                                        : document.getElementById(previewContainer);

                                // #B147 — previewContainer is a getElementById RESULT
                                // (element or null); typeof(null) is 'object', so the
                                // bare typeof check passed for a MISS, stored a null
                                // container, and the success handler later dereferenced
                                // it (TypeError). Require a truthy element — the
                                // architecture-index typeof-null guard pattern.
                                if ( typeof(previewContainer) != 'undefined' && previewContainer ) {
                                    hasPreviewContainer = true;
                                }

                                var hiddenFields        = []
                                    , mandatoryFields   = [
                                        'name'
                                        , 'group'
                                        , 'originalFilename'
                                        , 'ext'
                                        , 'encoding'
                                        , 'size'
                                        , 'height' // will be removed depending on the mime type
                                        , 'width' // will be removed depending on the mime type
                                        , 'location'
                                        , 'mime'
                                        , 'preview'
                                    ]
                                ;

                                // #B960 — the hidden fields are built when the staging succeeds (see onUpload);
                                // the reset triggers the page already holds are bound here, as the build bound
                                // them when it ran at the selection (#B858)
                                // was: hiddenFields = buildUploadHiddenFields($el, fieldPrefix, files.length, mandatoryFields, true);
                                for (var _r = 0, _rLen = files.length; _r < _rLen; ++_r) {
                                    bindUploadResetOrDeleteTrigger('reset', $el, _r);
                                }

                                $uploadForm.uploadProperties = {
                                    id                  : $el.form.id || $el.getAttribute('id'),
                                    uploadTriggerId     : $el.id,
                                    $form               : $el.form,
                                    errorField          : errorField,
                                    progressContainer   : progressContainer, // #R8 — string id
                                    dropzoneContainer   : dropzoneContainer, // #R8 slice 2 — string id, explicit-only
                                    mandatoryFields     : mandatoryFields,
                                    uploadFields        : hiddenFields,
                                    hasPreviewContainer : hasPreviewContainer,
                                    isPopinContext      : !!$ownerPopin // #B572 — true iff the file's form is inside a popin; nothing reads it, the key is kept for shape
                                };
                                if (hasPreviewContainer) {
                                    $uploadForm.uploadProperties.previewContainer = previewContainer;
                                }
                            }

                            // Success event
                            if (eventOnSuccess) {
                                $uploadForm.setAttribute('data-gina-form-event-on-submit-success', eventOnSuccess);
                            } else {
                                $uploadForm.setAttribute('data-gina-form-event-on-submit-success', 'onGenericXhrResponse');
                            }
                            // Error event
                            if (eventOnError) {
                                $uploadForm.setAttribute('data-gina-form-event-on-submit-error', eventOnError);
                            } else {
                                $uploadForm.setAttribute('data-gina-form-event-on-submit-error', 'onGenericXhrResponse');
                            }
                            // #R8 — upload-progress event (no default: absent attribute
                            // means no `.hform` progress channel for this upload form)
                            if (eventOnProgress) {
                                $uploadForm.setAttribute('data-gina-form-event-on-upload-progress', eventOnProgress);
                            }
                            // #B729 — a file chosen while this input's previous staging request is
                            // still on the wire supersedes that request: the input now shows the new
                            // file, so only the new file's metadata may reach the form. Without this
                            // the one-request-at-a-time gate in send() returned silently, the new
                            // selection was never sent, and the earlier request filled the form with
                            // the file the user had just replaced. A superseded request settles
                            // through `abort.<id>` only: no error, no on-error callback.
                            $uploadForm.setAttribute('data-gina-form-sync', 'replace');


                            // adding for to current document
                            if ($ownerPopin) {
                                //$ownerPopin.$target.appendChild($uploadForm)
                                document.getElementById($ownerPopin.id).appendChild($uploadForm)
                            } else {
                                document.body.appendChild($uploadForm)
                            }
                        } else {
                            // #B858 — a selection that finds the input's virtual upload form reads its
                            // properties from the document's element: in a popin the lookup above reads a
                            // parsed COPY of the popin, without them. #B960 — its hidden fields are built
                            // when the staging succeeds (see onUpload), no longer here.
                            $uploadForm = document.getElementById(uploadFormId) || $uploadForm;
                            // was: if ( $el.form && $uploadForm.uploadProperties ) {
                            // was:     $uploadForm.uploadProperties.uploadFields = buildUploadHiddenFields($el, getUploadFieldPrefix($el), files.length, $uploadForm.uploadProperties.mandatoryFields, false);
                            // was: }
                        }

                        // #R8 — upload-progress kickoff: show activity from selection
                        // time (covers the FileReader read/assembly phase before the
                        // first wire event). Runs on EVERY selection — the create
                        // block above is create-only.
                        if ( $uploadForm.uploadProperties && $uploadForm.uploadProperties.progressContainer ) {
                            updateUploadProgressIndicator($uploadForm.uploadProperties.progressContainer, 'preparing');
                        }

                        // #A11Y7/U2 — announce the transition into "uploading". Note this
                        // is deliberately NOT gated on `progressContainer`: the indicator is
                        // opt-in by presence, but a user who cannot see it is precisely the
                        // one who needs to be told the upload began.
                        // The announcement targets the file input's REAL owning form, not
                        // `$uploadForm` (the virtual one built just above): the real form is
                        // where `bindForm` already stood up a live region, so upload status
                        // and validation errors share one region instead of splitting across
                        // two. Selection always sends today — the `.send()` below is
                        // unconditional and `data-gina-file-autosend="false"` is still a TODO
                        // — so this is a true start; gate it if that ever lands.
                        if ( $uploadForm.uploadProperties && $uploadForm.uploadProperties.uploadTriggerId ) {
                            var $a11yUploadInput = document.getElementById($uploadForm.uploadProperties.uploadTriggerId);
                            if ( $a11yUploadInput && $a11yUploadInput.form ) {
                                announceA11yStatus($a11yUploadInput.form, a11yLabel('uploadStarted'));
                            }
                        }

                        // binding form
                        try {
                            var $uploadFormValidator = getFormById(uploadFormId);
                            // create a FormData object which will be sent as the data payload
                            var formData = new FormData();
                            // add the files to formData object for the data payload
                            var file = null;
                            for (var l = 0, lLen = files.length; l < lLen; ++l) {
                                file = files[l];
                                formData.append(fileId, file, file.name);
                            }


                            $uploadFormValidator
                                // .on('error', function(e, result) {
                                //     console.error('[error] ', '\n(e)' + e, '\n(result)' + result)
                                // })
                                // .on('success', function(e, result){

                                //     var $el = e.target;
                                //     var $preview = null, $ul = null, $li = null, $img = null;
                                //     var previewId = $el.getAttribute('data-gina-form-upload-preview') || null;
                                //     if (previewId)
                                //         $preview = document.getElementById(previewId);


                                //     var files = result.files;
                                //     if ($preview) {
                                //         $preview.innerHTML = '';
                                //         $ul = document.createElement("ul");
                                //         for (var f = 0, fLen = files.length; f<fLen; ++f) {
                                //             $li = document.createElement("li");
                                //             $img = document.createElement("img");

                                //             $img.src = files[f].tmpSrc;
                                //             $img.width = files[f].width;
                                //             $img.height = files[f].height;

                                //             $li.appendChild($img);
                                //             $ul.appendChild($li);
                                //         }
                                //         $preview.appendChild($ul);
                                //     }

                                // })
                                /**.on('progress', function(evt, result) {

                                percentComplete = result.progress;

                                $progress.text(percentComplete + '%');
                                $progress.width(percentComplete + '%');

                                if (percentComplete === 100) {
                                    $progress.html('Done');
                                }

                                // if (evt.lengthComputable) {
                                //   // calculate the percentage of upload completed
                                //   var percentComplete = evt.loaded / evt.total;
                                //   percentComplete = parseInt(percentComplete * 100);

                                //   // update the Bootstrap progress bar with the new percentage
                                //   $progress.text(percentComplete + '%');
                                //   $progress.width(percentComplete + '%');

                                //   // once the upload reaches 100%, set the progress bar text to done
                                //   if (percentComplete === 100) {
                                //     $progress.html('Done');
                                //   }

                                // }
                                }) */
                                .send(formData, { withCredentials: true/** , isSynchrone: true*/ });

                        } catch (formErr) {
                            throw formErr;
                        }
                    }
                }) });


            }
        }// EO Binding input

        /**
         * Live-checks a <select> after its `change`: validates the select alone, then, in that
         * pass's callback, the whole form, and displays each pass's error for this select only.
         * The element is always `$el`, never the global `event` (#B781). The whole-form pass
         * collects and validates with the form's own rules (#B915).
         *
         * @inner
         * @private
         * @param {HTMLSelectElement} $el - The select that changed
         * @param {object} $form - The form's validator record (`target`, `rules`)
         * @returns {void}
         */
        var updateSelect = function($el, $form) {
            $el.setAttribute('data-value', $el.value);
            // If Live check enabled, proceed to silent validation
            // #B176: the `&&` used to sit INSIDE test() — an explicit
            // `data-gina-form-live-check-enabled="false"` (a truthy string)
            // short-circuited to the rules-count boolean, which stringifies
            // to "true" and matched, so THIS gate ignored the opt-out.
            // Scope (measured at the fix's parent): only this gate and the
            // bindForm silent-validation gate were defective. The three
            // registerForLiveChecking sites already tested the attribute
            // alone, so an opted-out form never got text as-you-type — the
            // pre-fix behaviour was an incoherent middle, not a wholesale
            // ignore. Do not restate this as "the opt-out did nothing".
            // was: /^(true)$/i.test($form.target.dataset.ginaFormLiveCheckEnabled && $form.rules.count() > 0)
            if (
                /^(true)$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) && $form.rules.count() > 0
                // #B1037 — a reset restores values, it touches nothing: `resetFields` ends with the one
                // pass of a reset
                && !instance.$forms[$el.form.getAttribute('id')].isBeingReseted
            ) {
                var localField = {}, $localField = {}, $localForm = null;
                // #B781 — the select is read from `$el`, the element this function is given. It
                // was read from the global `event` (`window.event`), which is the `change` only
                // while that dispatch runs: validate() calls back inside its own `validated.<id>`
                // dispatch on the node it validated, so in the whole-form pass below the target
                // was the FORM, the touched field's name became the form's own `name`, and the
                // select's error from the whole-form check was never displayed.
                // was: localField[event.target.name] = event.target.value; (and each event.target below)
                $localForm = $el.form;
                localField[$el.name]     = $el.value;
                $localField[$el.name]    = $el;

                // #B1037 — same stale pass as processEvent's (keep the two copies in sync)
                var resetCountAtStart = instance.$forms[$localForm.getAttribute('id')].resetCount || 0;
                var isStaleAfterReset = function() {
                    return ( instance.$forms[$localForm.getAttribute('id')].resetCount || 0 ) != resetCountAtStart;
                };

                instance.$forms[$localForm.getAttribute('id')].isValidating = true;
                validate($el, localField, $localField, $form.rules, function onLiveValidation(result){
                    instance.$forms[$localForm.getAttribute('id')].isValidating = false;
                    if ( isStaleAfterReset() ) {
                        return;
                    }
                    var isFormValid = result.isValid();
                    //console.debug('onSilentPreGlobalLiveValidation: '+ isFormValid, result);
                    if (isFormValid) {
                        //resetting error display
                        handleErrorsDisplay($localForm, {}, result.data, $el.name);
                    } else {
                        handleErrorsDisplay($localForm, result.error, result.data, $el.name);
                    }
                    //updateSubmitTriggerState( $localForm, isFormValid );
                    // data-gina-form-required-before-submit
                    //console.debug('====>', result.isValid(), result);

                    // Global check required: on all fields
                    var $gForm = $localForm, gFields = null, $gFields = null, gRules = null;
                    var formId = $gForm.getAttribute('id');
                    // #B915 — collect with the form's own rules, the rule set the pass below validates
                    // with. `rules` here is bindForm's: the rule REGISTRY, keyed by rule-set name, so
                    // `rules[<field>]` was undefined for every field and #B221's arm never collected an
                    // unchecked required radio group: the pass read valid and the submit trigger opened
                    // after a select change. addLiveForInput's pass collects with the form's rules (its
                    // own `var rules = $form.rules`).
                    // was: var gValidatorInfos = excludeWithheldAutofill(getFormValidationInfos($gForm, rules)); // #B478
                    var gValidatorInfos = excludeWithheldAutofill(getFormValidationInfos($gForm, instance.$forms[formId].rules)); // #B478
                    gFields  = gValidatorInfos.fields;
                    $gFields = gValidatorInfos.$fields;
                    gRules   = instance.$forms[formId].rules;
                    // Don't be tempted to revome fields that has already been validated
                    instance.$forms[formId].isValidating = true;
                    validate($gForm, gFields, $gFields, gRules, function onSilentGlobalLiveValidation(gResult){
                        instance.$forms[formId].isValidating = false;
                        if ( isStaleAfterReset() ) {
                            return;
                        }
                        console.debug('[updateSelect]: onSilentGlobalLiveValidation: '+ gResult.isValid(), gResult);
                        // Fixed on 2025-03-16
                        var isFormValid = gResult.isValid();
                        if (!isFormValid) {
                            instance.$forms[formId].errors = gResult.error;
                            // Fixed on 2026-04-09 - only display errors for the touched field
                            var _touchedField = $el.name;
                            if ( typeof(gResult.error[_touchedField]) != 'undefined' ) {
                                handleErrorsDisplay($gForm, gResult.error, gResult.data, _touchedField);
                            }
                        }
                        // #B136 — same stale-clear as processEvent's global pass (keep the
                        // two copies in sync): the fresh pass is valid but the store still
                        // holds earlier errors — clear each previously-errored field's
                        // display, not just the touched field's.
                        else if ( isFormValid && instance.$forms[formId].errors && instance.$forms[formId].errors.count() > 0 ) {
                            var staleErrors = instance.$forms[formId].errors;
                            instance.$forms[formId].errors = {};
                            for (var staleField in staleErrors) {
                                handleErrorsDisplay($gForm, {}, null, staleField);
                            }
                        }

                        updateSubmitTriggerState( $gForm, isFormValid);
                        // #B1038 — no `once` is in scope here: the assignment wrote the page's `window.once`.
                        // was: once = false;
                    })

                });
            }
        };
        // BO binding select
        var selectedIndex = null, selectedValue = null;
        for (var s = 0, sLen = $select.length; s < sLen; ++s) {
            checkForRuleAlias($form.rules, $select[s]);

            elId = $select[s].getAttribute('id');

            if (elId && /^gina\-toolbar/.test(elId)) continue;

            if (!elId || elId == '') {
                elId = 'select.' + uuid();
                $select[s].setAttribute('id', elId)
            }

            formElementGroupTmp = $select[s].getAttribute('data-gina-form-element-group');
            if (formElementGroupTmp) {
                let _name = $select[s].getAttribute('name') || elId;
                if (_name === elId) {
                    $select[s].setAttribute('name', elId)
                }
                allFormGroupedElements[elId] = {
                    id      : elId,
                    name    : _name,
                    group   : formElementGroupTmp,
                    target  : $select[s]
                };
            }

            $form.boundListeners.push({ el: $select[s], evt: 'change', fn:
            addListener(gina, $select[s], 'change', function(event) {
                var $el = event.target;

                if (/select/i.test($el.type) ) {
                    updateSelect($el, $form);
                }
            }) });


            if ($select[s].options && !$form.fieldsSet[ elId ]) {
                selectedIndex = 0;
                selectedValue = $select[s].getAttribute('data-value') || null;
                if ( selectedValue ) {
                    for (var o = 0, oLen = $select[s].options.length; o < oLen; ++o ) {
                        if ( $select[s].options[o].value == selectedValue) {
                            selectedIndex = o;
                            $select[s].selectedIndex = selectedIndex;
                            break
                        }
                    }
                }

                if ( typeof($select[s].options[$select[s].selectedIndex]) != 'undefined' && $select[s].options[ $select[s].selectedIndex ].index ) {
                    selectedIndex = $select[s].options[ $select[s].selectedIndex ].index
                }

                if (
                    $select[s].options.length > 0
                    && typeof($select[s].options[ selectedIndex ]) != 'undefined'
                ) {
                    selectedValue = $select[s].options[ selectedIndex ].value;
                }

                $form.fieldsSet[ elId ] = {
                    id              : elId,
                    name            : $select[s].name || null,
                    value           : selectedValue || null,
                    selectedIndex   : selectedIndex || 0
                };

                // update select
                if (
                    typeof($select[s].selectedIndex) != 'undefined'
                    && $select[s].selectedIndex > -1
                ) {
                    $select[s].options[ selectedIndex ].selected = true;
                    $select[s].setAttribute('data-value',  $select[s].options[ selectedIndex ].value);
                }

            }
        }// EO binding select

        // group dependencies handling
        /**
         * Sets the fields whose `data-gina-form-element-group` holds the checkbox `elId` (as one of its
         * space-separated ids, #B923; radios and checkboxes among them are skipped) to the checkbox's state:
         * enabled and included while it is ticked, disabled and excluded otherwise. Called when a
         * grouped checkbox is clicked (`excluded` decides) and, through updateGroupChildrenState, for
         * each checkbox grouped under a master (`isCalledHasDependency`: the checkbox's own state
         * decides, and a disabled checkbox counts as unticked, #B919).
         *
         * @inner
         * @param {string} elId - the checkbox's id; it must be a grouped element of the form
         * @param {string} group - the checkbox's own group
         * @param {boolean} excluded - the state applied when `isCalledHasDependency` is false
         * @param {boolean} [isCalledHasDependency=false] - true when the checkbox's own state decides
         * @returns {undefined}
         * @throws {Error} when `elId` is not a grouped element of the form
         */
        var updateReletadItems = function(elId, group, excluded, isCalledHasDependency) {

            if ( typeof(isCalledHasDependency) == 'undefined' ) {
                isCalledHasDependency = false;
            }

            if ( typeof(allFormGroupedElements[elId]) == 'undefined' ) {
                throw new Error('Radio & Checkbox dependencies not met: you must use the ID attribue of the `master element` as the `data-gina-form-element-group`')
            }

            var elIdIsChecked = null
                , re = null
                // #B929 — every regexp character of the id is escaped (`- _ @ # . [ ]` were): `a+b` matched `ab`, `a(b` threw.
                // was: , namedId = elId.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&')
                , namedId = elId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                //, name = $el.getAttribute('name').replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&')
            ;
            // #B919 — a checkbox that is disabled counts as unticked: when its own master is switched
            // off (handleGroupDependencies disables it), the fields that name it follow it off, though
            // it may still be ticked. The branch #B919 removed from handleGroupDependencies hid this.
            // was: elIdIsChecked = allFormGroupedElements[elId].target.checked;
            elIdIsChecked = allFormGroupedElements[elId].target.checked && !allFormGroupedElements[elId].target.disabled;
            //console.debug('current id ', elId, excluded);
            for (let id in allFormGroupedElements) {
                // ignore triggers
                if ( /radio|checkbox/i.test(allFormGroupedElements[id].target.type) )
                    continue;

                let hasBeenUpdated = false;
                // #B923 — a group lists whole ids separated by spaces, so `elId` is matched as one of
                // them, never inside a longer id: the checkbox `doc` drove the fields of `doc-2`.
                // was: re = new RegExp(namedId);
                re = new RegExp('(^|\\s)' + namedId + '(\\s|$)');
                // #B929 — the second test is gone: its result never mattered (`re && re2 || re` is `re`), and
                // building it from the raw group threw for a master id holding `(`.
                // was: re2 = new RegExp(group);
                // was: if ( re.test(allFormGroupedElements[id].group) && re2.test(allFormGroupedElements[id].group) || re.test(allFormGroupedElements[id].group) )
                if ( re.test(allFormGroupedElements[id].group) ) {
                    // init default state: disable all;
                    allFormGroupedElements[id].target.disabled = true;
                    // adding custom rule for this case
                    if ( typeof($form.rules[ allFormGroupedElements[id].name ]) == 'undefined' ) {
                        $form.rules[ allFormGroupedElements[id].name ] = {}
                    }
                    $form.rules[ allFormGroupedElements[id].name ].exclude = true;

                    // triggered by click on the radio group
                    if (isCalledHasDependency) {
                        //console.debug('In Group #1 ', 'excluded:'+excluded, 'disabled:'+allFormGroupedElements[id].target.disabled, allFormGroupedElements[id].name, checkBoxGroup, ' VS ', allFormGroupedElements[id].group);
                        allFormGroupedElements[id].target.disabled = (elIdIsChecked) ? false : true;
                        $form.rules[ allFormGroupedElements[id].name ].exclude = (elIdIsChecked) ? false : true;
                        //console.debug('In Group #1 fixed to -> ', 'excluded:'+excluded, 'disabled:'+allFormGroupedElements[id].target.disabled);
                        continue;
                    }
                    // triggered by click on the checkbox
                    //console.debug('In Group #2 ', 'excluded:'+excluded, 'disabled:'+allFormGroupedElements[id].target.disabled, allFormGroupedElements[id].name, checkBoxGroup, ' VS ', allFormGroupedElements[id].group);
                    allFormGroupedElements[id].target.disabled = excluded;
                    $form.rules[ allFormGroupedElements[id].name ].exclude = excluded;
                    //console.debug('In Group #2 fixed to -> ', 'excluded:'+excluded, 'disabled:'+allFormGroupedElements[id].target.disabled);
                    continue;
                }
                //console.debug('elId: '+elId, 'isCalledHasDependency:'+isCalledHasDependency, 'hasBeenUpdated:'+ hasBeenUpdated, 'excluded:'+excluded, 'disabled:'+allFormGroupedElements[id].target.disabled, allFormGroupedElements[id].name, 'elIdIsChecked:'+elIdIsChecked, 'inGroup:'+re.test(allFormGroupedElements[id].group) );

            }

            return
        };
        var handleCheckBoxGroupDependencies = function($form, $el, checkBoxGroup, isCalledHasDependency) {


            if ( typeof(isCalledHasDependency) == 'undefined' ) {
                isCalledHasDependency = false;
            }
            if (isCalledHasDependency && typeof(allFormGroupedElements[$el.id]) != 'undefined' ) {
                var excluded = /true/i.test($el.checked) ? false : true;
                return updateReletadItems($el.id, allFormGroupedElements[$el.id].group, excluded, isCalledHasDependency)
            }


            var item = $el.name;
            if (withRules && typeof($form.rules[item]) == 'undefined' ) {
                $form.rules[item] = {}
            }
            if ( /^true$/i.test($el.checked) ) {
                if (withRules) {
                    $form.rules[item].exclude = false;
                    if ( typeof(allFormGroupedElements[$el.id]) != 'undefined' ) {
                        updateReletadItems($el.id, allFormGroupedElements[$el.id].group, false, isCalledHasDependency)
                    }
                }
            } else {
                //elGroup[item].disabled = true;
                if (withRules) {
                    $form.rules[item].exclude = true;
                    if ( typeof(allFormGroupedElements[$el.id]) != 'undefined' ) {
                        updateReletadItems($el.id, allFormGroupedElements[$el.id].group, true, isCalledHasDependency)
                    }
                }
            }
        };
        var updateCheckBox = function($el, isInit) {
            if ( typeof(isInit) == 'undefined' ) {
                isInit = false;
            }

            var triggerHandleCheckBoxGroupDependencies = function($el, checkBoxGroup, isExcluded) {
                if (checkBoxGroup) {
                    handleCheckBoxGroupDependencies($form, $el, checkBoxGroup);
                } else {
                    for (let id in allFormGroupedElements) {
                        if (
                            re.test(allFormGroupedElements[id].group)
                            ||
                            re.test(allFormGroupedElements[id].target.getAttribute('data-gina-form-element-group'))
                        ) {
                            allFormGroupedElements[id].target.disabled = isExcluded;
                        }
                    }
                }
            }

            // Preventing jQuery setting `on` value when input is not checked
            if (isInit && /^(on)$/i.test($el.value) && !$el.checked) {
                $el.value = false
            }
            var localValue  = $el.getAttribute('data-value') || $el.getAttribute('value') || $el.value;
            localValue = (/^(true|on)$/.test(localValue)) ? true : localValue;

            if (localValue === '') {
                localValue = false
            }
            var isLocalBoleanValue = ( /^(true|on|false)$/i.test(localValue) ) ? true : false;
            // #49: value-driven initial ticking is legacy behavior — the HTML `checked`
            // attribute decides the initial state unless the form explicitly opts in.
            if (isInit && isLocalBoleanValue && isCheckboxValueAsState($form)) { // on checkbox init (legacy value-as-state mode)
                // update checkbox initial state
                // Value defines checked state by default
                if ( /^true$/i.test(localValue) && !$el.checked) {
                    $el.checked = true;
                } else if ( /^false$/i.test(localValue) && $el.checked) {
                    $el.checked = false;
                }
            }
            var checked     = $el.checked;

            var checkBoxGroup   = $el.getAttribute('data-gina-form-element-group') || null;
            // #B923 — matched as one whole id of a group, never inside a longer one (`cb-1` drove `cb-10`'s fields).
            // was: var re              = new RegExp($el.id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&'));
            // #B929 — every regexp character of the id is escaped.
            // was: var re              = new RegExp('(^|\\s)' + $el.id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&') + '(\\s|$)');
            var re              = new RegExp('(^|\\s)' + $el.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)');
            // #B1037 — during a reset, a master's group is applied on the timer below, after the reset's
            // pass has read the form with the group's old state: that timer reads it again.
            var isGroupReadAfterReset = false;
            if ( !isInit && $form.isBeingReseted ) {
                for (let id in allFormGroupedElements) {
                    if ( re.test(allFormGroupedElements[id].group) ) {
                        isGroupReadAfterReset = true;
                        break;
                    }
                }
            }
            var readGroupAfterReset = function() {
                if ( isGroupReadAfterReset && instance.$forms[$form.id] ) {
                    revalidateSilently(instance.$forms[$form.id]);
                }
            };
            // set to checked if not checked: false -> true
            if ( !checked || checked == 'null' || checked == 'false' || checked == '' ) {

                // prevents ticking behavior
                if (!isInit) {
                    setTimeout(function () {
                        $el.checked = false;
                        // means that the checkbox is member of another group
                        triggerHandleCheckBoxGroupDependencies($el, checkBoxGroup, true);
                        updateGroupChildrenState($el);
                        readGroupAfterReset();
                    }, 0);
                } else {
                    updateGroupChildrenState($el);
                }


                $el.removeAttribute('checked');
                if (isLocalBoleanValue) {
                    $el.value = false;
                    $el.setAttribute('value', 'false');
                    if ( typeof($el.getAttribute('data-value') != 'undefined' ) )
                        $el.setAttribute('data-value', 'false');
                }


            } else {

                // prevents ticking behavior
                if (!isInit) {
                    setTimeout(function () {
                        $el.checked = true;
                        // means that the checkbox is member of another group
                        triggerHandleCheckBoxGroupDependencies($el, checkBoxGroup, false);
                        updateGroupChildrenState($el);
                        readGroupAfterReset();
                    }, 0);
                    $el.setAttribute('checked', 'checked');
                } else {
                    updateGroupChildrenState($el);
                }

                if (isLocalBoleanValue) {
                    $el.value = true;
                    $el.setAttribute('value', true);
                    if ( typeof($el.getAttribute('data-value') != 'undefined' ) )
                        $el.setAttribute('data-value', true);
                }

            }
        };

        var updateGroupChildrenState = function($groupMaster) {
            // #B923 — matched as one whole id of a group, never inside a longer one.
            // was: var re = new RegExp($groupMaster.id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&'));
            // #B929 — every regexp character of the id is escaped.
            // was: var re = new RegExp('(^|\\s)' + $groupMaster.id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&') + '(\\s|$)');
            var re = new RegExp('(^|\\s)' + $groupMaster.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)');
            // Handle extended groups
            for (let id in allFormGroupedElements) {
                if (
                    /checkbox/i.test(allFormGroupedElements[id].target.type) && re.test(allFormGroupedElements[id].group)
                    ||
                    /checkbox/i.test(allFormGroupedElements[id].target.type) && re.test(allFormGroupedElements[id].target.getAttribute('data-gina-form-element-group'))
                ) {
                    handleCheckBoxGroupDependencies($form, allFormGroupedElements[id].target, allFormGroupedElements[id].group, true);
                }
            }
        }

        /**
         * Applies the radio `$el`'s state to the fields that depend on it: every grouped element
         * whose `data-gina-form-element-group` holds `$el`'s id (as one of its space-separated ids, #B923) is
         * enabled and included while `$el` is checked, disabled and excluded otherwise; then each
         * checkbox among them passes its own state on to the fields that name it
         * (updateGroupChildrenState). updateRadio runs it for every radio at bind, for the clicked
         * radio, and for each peer a checked radio unchecks. The fields of other masters, and a
         * field whose group names no element, are left as they are (#B919).
         *
         * A dependent field names the master's id, not its name: the name groups the radios.
         *
         * @example
         * <input type="radio" id="plan-annual" name="plan" value="annual">
         * <input type="hidden" name="discountCode" value="A10" data-gina-form-element-group="plan-annual">
         *
         * @inner
         * @param {HTMLInputElement} $el - the radio
         * @param {boolean} [isOnResetMode] - passed for a peer the click unchecked; not otherwise used
         * @returns {undefined}
         */
        var handleGroupDependencies = function($el, isOnResetMode) {
            isOnResetMode = ( typeof(isOnResetMode) != 'undefined' && isOnResetMode) ? true: false;

            //console.debug('reset: '+isOnResetMode, $el.id, $el.checked);
            // #B929 — every regexp character of the id is escaped.
            // was: var extendedGroupName = $el.id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&')
            var extendedGroupName = $el.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                , re = null
            ;
            // parse grouped elements: allFormGroupedElements
            // init
            // #B923 — matched as one whole id of a group, never inside a longer one (`opt` drove `opt-2`'s fields).
            // was: re = new RegExp(extendedGroupName);
            re = new RegExp('(^|\\s)' + extendedGroupName + '(\\s|$)');
            for (let id in allFormGroupedElements) {
                // #B919 — was: the branch below disabled, and excluded, EVERY grouped field that is
                // not a radio or a checkbox, whichever radio this runs for; only the next branch
                // re-enabled the fields of $el's own group. So a radio click, or the bind of a later
                // radio, turned off the fields of every other checked master (a checkbox master's too)
                // and of a group naming no element. A field now changes only with a master it names.
                // if (!/checkbox|radio/i.test(allFormGroupedElements[id].target.type)) {
                //     allFormGroupedElements[id].target.disabled = true;
                //     // adding custom rule for this case
                //     if ( typeof($form.rules[ allFormGroupedElements[id].name ]) == 'undefined' ) {
                //         $form.rules[ allFormGroupedElements[id].name ] = {}
                //     }
                //     $form.rules[ allFormGroupedElements[id].name ].exclude = true;
                // }

                if (
                    re.test(allFormGroupedElements[id].group)
                    ||
                    re.test(allFormGroupedElements[id].target.getAttribute('data-gina-form-element-group').replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&'))
                ) {
                    // init default
                    allFormGroupedElements[id].target.disabled = true;
                    // adding custom rule for this case
                    if ( typeof($form.rules[ allFormGroupedElements[id].name ]) == 'undefined' ) {
                        $form.rules[ allFormGroupedElements[id].name ] = {}
                    }

                    if (/^(true|on)$/i.test($el.checked)) {
                        allFormGroupedElements[id].target.disabled = false;
                        $form.rules[ allFormGroupedElements[id].name ].exclude = false;
                    } else {
                        allFormGroupedElements[id].target.disabled = true;
                        $form.rules[ allFormGroupedElements[id].name ].exclude = true;
                    }
                }
            }
            // Handle extended groups
            updateGroupChildrenState($el);
        }

        // BO Binding radio
        var radioGroup = null;
        var updateRadio = function($el, isInit, isTriggedByUser) {
            isInit = ( typeof(isInit) == 'undefined' || !isInit ) ? false : true;
            isTriggedByUser = ( typeof(isTriggedByUser) == 'undefined' || !isTriggedByUser ) ? false : true;

            // [HTML5 form-reassociation] Reconcile the IDL `.checked` property with the
            // `checked` HTML attribute on init when they disagree. Background: when
            // multiple form-reassociated radios share a `name` AND are DOM descendants of
            // a common ancestor `<form>`, Chromium-based browsers uncheck the earlier ones
            // at parse time even though each radio belongs to a distinct form-owner per
            // the HTML5 spec — leaving `.checked = false` while the `checked` HTML
            // attribute is still present. Aligning the IDL state with the attribute
            // matches the author's intent and is a no-op for the normal (non-reassociated)
            // shape where the two already agree.
            if ( isInit && !$el.checked && $el.hasAttribute('checked') ) {
                $el.checked = true;
            }

            var checked = $el.checked, evt = null;
            var isBoolean = /^(true|false)$/i.test($el.value);

            // [HTML5 form-reassociation] Scope the mutual-exclusion peer set by form-owner
            // per HTML5 spec ("the radio button group that contains a radio button a also
            // contains all the other input elements b that fulfill ... b's form owner is
            // a's form owner"). `getElementsByName` returns same-name radios across the
            // whole document regardless of owner — without this filter, unchecking peers
            // cross-fires into other forms whose radios happen to share the name.
            var rawRadioGroup = document.getElementsByName($el.name);
            radioGroup = Array.prototype.filter.call(rawRadioGroup, function(_r) {
                return _r.form === $el.form;
            });

            // loop if radio group
            for (let r = 0, rLen = radioGroup.length; r < rLen; ++r) {
                if (radioGroup[r].id !== $el.id && checked) {
                    radioGroup[r].checked = false;
                    radioGroup[r].removeAttribute('checked');
                    handleGroupDependencies(radioGroup[r], true)
                }
            }


            if (isInit) {
                handleGroupDependencies($el);
                return;
            }

            if ( !checked || checked == 'null' || checked == 'false' || checked == '' ) {

                // prevents ticking behavior
                setTimeout(function () {
                    if (isTriggedByUser) {
                        handleGroupDependencies($el);
                        return;
                    }
                    $el.checked = true;
                    $el.setAttribute('checked', 'checked');
                }, 0)

            } else {

                // prevents ticking behavior
                setTimeout(function () {
                    if (isTriggedByUser) {
                        handleGroupDependencies($el);
                        return;
                    }
                    $el.checked = false;
                    $el.removeAttribute('checked');
                }, 0)
            }

            if (isBoolean) { // force boolean value
                $el.value = (/^true$/.test($el.value)) ? true : false
            }
            // fix added on 2020/09/25 :
            return;
        }// EO Binding radio

        for (var i = 0, iLen = $inputs.length; i < iLen; ++i) {
            type    = $inputs[i].getAttribute('type');

            if ( typeof($inputs[i].id) == 'undefined' || $inputs[i].id == '' ) {
                $inputs[i].id = type +'-'+ uuid();
                $inputs[i].setAttribute('id', $inputs[i].id)
            }


            // recover default state only on value === true || false || on
            if (
                typeof(type) != 'undefined'
                && /^checkbox$/i.test(type)
            ) {

                // if is master of a group, init children default state
                if (
                    $inputs[i].disabled
                    && allFormGroupNames.indexOf($inputs[i].id) > -1
                    ||
                    !$inputs[i].checked
                    && allFormGroupNames.indexOf($inputs[i].id) > -1
                ) {
                    // updateGroupChildrenState($inputs[i]);
                    // #B923 — matched as one whole id of a group, never inside a longer one.
                    // was: let re = new RegExp( $inputs[i].id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&') );
                    // #B929 — every regexp character of the id is escaped.
                    // was: let re = new RegExp( '(^|\\s)' + $inputs[i].id.replace(/\-|\_|\@|\#|\.|\[|\]/g, '\\$&') + '(\\s|$)' );
                    let re = new RegExp( '(^|\\s)' + $inputs[i].id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)' );
                    for (let childElement in allFormGroupedElements ) {
                        if ( re.test(allFormGroupedElements[childElement].group) ) {
                            allFormGroupedElements[childElement].target.disabled = true;
                        }
                    }
                }

                evt = 'change.'+ $inputs[i].id;
                proceed = function ($el, evt) {

                    // recover default state only on value === true || false
                    $form.boundListeners.push({ el: $el, evt: evt, fn:
                    addListener(gina, $el, evt, function(event) {
                        updateCheckBox(event.target);

                        triggerEvent(gina, event.target, 'changed.'+ event.target.id);
                    }) });

                    // default state recovery
                    updateCheckBox($el, true);
                }

                if ( typeof(gina.events[evt]) != 'undefined' && gina.events[evt] == $inputs[i].id ) {
                    removeListener(gina, $inputs[i], evt);
                    proceed($inputs[i], evt)

                } else {
                    proceed($inputs[i], evt)
                }

            } else if (
                typeof(type) != 'undefined'
                && /^radio$/i.test(type)
            ) {

                evt = $inputs[i].id;
                //evt = 'change.'+ $inputs[i].id;

                proceed = function ($el, evt) {
                    // recover default state
                    $form.boundListeners.push({ el: $el, evt: evt, fn:
                    addListener(gina, $el, evt, function(event) {
                        //cancelEvent(event);
                        updateRadio(event.target);

                        triggerEvent(gina, event.target, 'changed.'+ event.target.id);
                    }) });

                    // default state recovery
                    updateRadio($el, true);
                }

                if ( typeof(gina.events[evt]) != 'undefined' && gina.events[evt] == $inputs[i].id ) {
                    removeListener(gina, $inputs[i], evt);
                    proceed($inputs[i], evt);
                } else {
                    proceed($inputs[i], evt)
                }
            }
        }


        evt = 'click';

        // [HTML5 form-reassociation support] Form-level proxy handler bodies extracted as
        // named expressions so the same handlers can be attached on $target (form-level —
        // captures bubbled events from in-tree controls) AND on each reassociated control
        // (per-control — events on reassociated controls bubble through THEIR ancestors,
        // not through $target, so the form-level listener never fires for them). Handler
        // bodies read event.target.id and dispatch via gina.events; they don't depend on
        // event.currentTarget being the form (the few places that reference currentTarget
        // are guarded fallbacks that no-op on a control).
        var resetProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387
            if (
                typeof(event.defaultPrevented) != 'undefined'
                && event.defaultPrevented
            ) {
                return false;
            }
            event.preventDefault();
            var _evt = $el.id;
            if (!_evt) return false;
            if ( !/^reset\./.test(_evt) ) {
                _evt = 'reset.'+$el.id
            }
            if (gina.events[_evt]) {
                triggerEvent(gina, $el, _evt, event.detail);
            }
        };
        var keydownProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387
            if ( typeof(event.defaultPrevented) != 'undefined' && event.defaultPrevented )
            return false;

            keyboardMapping[event.keyCode] = event.type == 'keydown';

            var _evt = $el.id;
            if (!_evt) return false;

            if ( !/^keydown\./.test(_evt) ) {
                _evt = 'keydown.'+$el.id
            }
            if (gina.events[_evt]) {
                // #B444 - dispatch FIRST and let the namespaced handler decide:
                // the native keydown is cancelled only when that handler asked
                // for it (it prevents the synthetic event on the paths it
                // re-implements, and deliberately does not on modifier chords,
                // per the interception's own contract). Cancelling BEFORE the
                // dispatch suppressed the browser's own editing commands for
                // every chord - on a real-Safari UA that made paste, select-all,
                // copy, cut and undo all dead on any live-checked
                // autocomplete-suppressed field, with no event observable
                // anywhere (gh issue #67).
                // was: cancelEvent(event); triggerEvent(gina, $el, _evt, event.detail, event);
                var _syntheticEvt = triggerEvent(gina, $el, _evt, event.detail, event);
                if ( _syntheticEvt && _syntheticEvt.defaultPrevented ) {
                    cancelEvent(event);
                }
            }
        };
        var keyupProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387
            if ( typeof(event.defaultPrevented) != 'undefined' && event.defaultPrevented )
            return false;

            if (keyboardMapping[event.keyCode]) {
                delete keyboardMapping[event.keyCode]
            }

            var _evt = $el.id;
            if (!_evt) return false;
            if ( !/^keyup\./.test(_evt) ) {
                _evt = 'keyup.'+$el.id
            }
            if (gina.events[_evt]) {
                cancelEvent(event);
                triggerEvent(gina, $el, _evt, event.detail, event);
            }
        };
        var focusinProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387
            if ( typeof(event.defaultPrevented) != 'undefined' && event.defaultPrevented )
            return false;

            var _evt = $el.id;
            if (!_evt) return false;

            if ( !/^focusin\./.test(_evt) ) {
                _evt = 'focusin.'+$el.id
            }
            if (gina.events[_evt]) {
                cancelEvent(event);

                // event.target.form works for both in-tree and reassociated controls
                // (form-association is owner-relationship-aware); event.currentTarget
                // is the form when attached form-level, the control when per-control.
                var formId      = event.target.form.getAttribute('id') || ((event.currentTarget && event.currentTarget.getAttribute) ? event.currentTarget.getAttribute('id') : null);
                var lastFocused = {
                    id  : $el.id,
                    name: $el.name
                };
                if (!instance.$forms[formId].lastFocused.length) {
                    instance.$forms[formId].lastFocused[0] = lastFocused;
                } else {
                    instance.$forms[formId].lastFocused.splice(0,0,lastFocused);
                }
                lastFocused = ( typeof(instance.$forms[formId].lastFocused[1]) != 'undefined' ) ? instance.$forms[formId].lastFocused[1].id : null;

                instance.$forms[formId].lastFocused.splice(2);

                triggerEvent(gina, $el, _evt, event.detail);
            }
        };
        var focusoutProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387
            if ( typeof(event.defaultPrevented) != 'undefined' && event.defaultPrevented )
                return false;

            var _evt = $el.id;
            if (!_evt) return false;

            if ( !/^focusout\./.test(_evt) ) {
                _evt = 'focusout.'+$el.id
            }
            if (gina.events[_evt]) {
                cancelEvent(event);

                triggerEvent(gina, $el, _evt, event.detail);
            }
        };
        var changeProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387
            if ( typeof(event.defaultPrevented) != 'undefined' && event.defaultPrevented )
            return false;

            var _evt = $el.id;
            if (!_evt) return false;

            if ( !/^change\./.test(_evt) ) {
                _evt = 'change.'+$el.id
            }
            if (gina.events[_evt]) {
                cancelEvent(event);
                triggerEvent(gina, $el, _evt, event.detail);
            }
        };
        var clickProxyHandler = function(event) {
            var $el = event.target;
            releaseAnswerFocusHold(event); // #B387

            // a click target removed from the DOM during its own dispatch
            // (e.g. an upload preview's reset/delete link) has no parent by
            // the time the event bubbles up to the form — nothing left to
            // proxy, and every parentNode read below would throw
            if ( !$el || !$el.parentNode ) {
                return;
            }

            var isCustomSubmit = false, isCaseIgnored = false;

            if (
                /(label)/i.test(event.target.tagName)
                    && typeof(event.target.control) != 'undefined'
                    && event.target.control != null
                    && /(checkbox|radio)/i.test(event.target.control.type)
                ||
                /(label)/i.test(event.target.parentNode.tagName)
                    && typeof(event.target.parentNode.control) != 'undefined'
                    && event.target.parentNode.control != null
                    && /(checkbox|radio)/i.test(event.target.parentNode.control.type)
            ) {
                var isCaseIgnored = (
                                    event.target.getAttribute('for')
                                    ||
                                    event.target.parentNode.getAttribute('for')
                                ) ? true : false
                ;
                $el = event.target.control || event.target.parentNode.control;

            }
            if (
                !$el.disabled
                && /(checkbox|radio)/i.test($el.type)
                && !isCaseIgnored
            ) {
                if ( /checkbox/i.test($el.type) ) {
                    return updateCheckBox($el);
                } else if ( /radio/i.test($el.type) ) {
                    return updateRadio($el, false, true);
                }
            }


            if (
                /(button|input)/i.test($el.tagName) && /(submit|checkbox|radio)/i.test($el.type)
                || /a/i.test($el.tagName) && $el.attributes.getNamedItem('data-gina-form-submit')
                || /a/i.test($el.parentNode.tagName) && $el.parentNode.attributes.getNamedItem('data-gina-form-submit')
            ) {
                var namedItem = $el.attributes.getNamedItem('data-gina-form-submit');
                var parentNamedItem = $el.parentNode.attributes.getNamedItem('data-gina-form-submit');
                if (
                    namedItem
                    ||
                    parentNamedItem
                ) {
                    isCustomSubmit = true;
                    // For form-level (event.currentTarget == form), reads the form's
                    // method attribute. For per-control on a reassociated submit, the
                    // currentTarget fallback yields null and the if(newFormMethod) below
                    // skips the override block — typical reassociated submits don't need it.
                    var newFormMethod = null;
                    var $methodSrc = (event.currentTarget && event.currentTarget.getAttribute) ? event.currentTarget : ($el.form || null);
                    if (namedItem) {
                        newFormMethod = $el.getAttribute('data-gina-form-submit-method') || ($methodSrc ? $methodSrc.getAttribute('method') : null);
                    } else {
                        newFormMethod = $el.parentNode.getAttribute('data-gina-form-submit-method') || ($methodSrc ? $methodSrc.getAttribute('method') : null);
                    }
                    if (newFormMethod) {
                        if (namedItem && $el.form) {
                            if ($el.form.setAttribute) {
                                $el.form.setAttribute('method', newFormMethod);
                            } else if (event.currentTarget && event.currentTarget.setAttribute) {
                                event.currentTarget.setAttribute('method', newFormMethod);
                            }
                        } else if ($el.parentNode.form) {
                            if ($el.parentNode.form.setAttribute) {
                                $el.parentNode.form.setAttribute('method', newFormMethod);
                            } else if (event.currentTarget && event.currentTarget.setAttribute) {
                                event.currentTarget.setAttribute('method', newFormMethod);
                            }
                        }
                    }
                }
                if ( typeof($el.id) == 'undefined' || !$el.getAttribute('id') ) {
                    $el.setAttribute('id', 'click.' + uuid() );
                    $el.id = $el.getAttribute('id')
                } else {
                    $el.id = $el.getAttribute('id')
                }


                if (/^click\./.test($el.id) || withRules) {

                    var _evt = $el.id;

                    if (!_evt) return false;

                    if ( !/^click\./.test(_evt) ) {
                        _evt = $el.id
                    }

                    if (
                        !$el.disabled
                        && /(checkbox|radio)/i.test($el.type)
                    ) {
                        if ( /checkbox/i.test($el.type) ) {
                            return updateCheckBox($el);
                        } else if ( /radio/i.test($el.type) ) {
                            return updateRadio($el, false, true);
                        }
                    }

                    if ( typeof(event.defaultPrevented) != 'undefined' && event.defaultPrevented )
                        return false;

                    if (
                        $el.type == 'submit' && !/^submit\./i.test(_evt)
                        ||
                        isCustomSubmit && !/^submit\./i.test(_evt)
                    ) {
                        _evt = 'submit.'+_evt;
                        instance.$forms[$form.id].submitTrigger = $form.submitTrigger = $el.id;
                    }
                    if ( $el.type == 'reset' && !/^reset\./i.test(_evt) ) {
                        _evt = 'reset.'+_evt
                    }

                    // #B246 — a gated or disabled submit trigger must not run the submit
                    // cycle. `updateSubmitTriggerState()` marks an invalid form's trigger
                    // with `data-gina-form-submit-gated` + a class (#B312 — the
                    // framework's own channel, no ARIA claim, precisely so the click
                    // still reaches us and the vocabulary stays honest), and
                    // `isTriggerDisabled` ALSO honours an AUTHORED aria/native disabled
                    // mark and the anchor in-flight lock.
                    //
                    // Intercept HERE — before the `submit.<id>` dispatch below — so
                    // `bindSubmitEl`'s handler never runs, `isSubmitting` is never latched
                    // and no send path is reachable. The click is still answered with a
                    // display-only reveal, so the user learns WHY the trigger is refused
                    // (which is what the operable-trigger design was bought for).
                    // Checked on the CLICKED element, not `$formInstance.submitTrigger`:
                    // a form may carry several submit buttons and only one registers.
                    //
                    // #B346 carve-out — when the gate's ONLY reason is a `query` verdict
                    // still on the wire (framework gated mark alone, no committed errors,
                    // in-flight marker present), the reveal has NOTHING to reveal and the
                    // refusal ate the click silently. Let that one state through: the
                    // normal submit cycle latches, arms its waiter, and the pending
                    // settle completes it (#B342) — valid ⇒ send, invalid ⇒ render +
                    // release. Every other refusal shape is unchanged.
                    if (
                        /^submit\./i.test(_evt) && isTriggerDisabled($el)
                        && !isAwaitingQueryVerdictOnly($el, $target, instance.$forms[$form.id] || $form)
                    ) {
                        cancelEvent(event);
                        revealValidationState( instance.$forms[$form.id] || $form );
                        return false;
                    }

                    // #B247 — arm the loading state on the element the user actually
                    // operated. DELIBERATELY after the #B246 gate above: a disabled
                    // trigger returns without starting anything, so arming it there
                    // would strand exactly the state this feature exists to release.
                    // `resolveTrigger` climbs to the owning button/anchor, because a
                    // click on a wrapped label (`<button><span>Save</span></button>`)
                    // targets the inner node, and the state belongs on the control the
                    // user perceives as the trigger.
                    if ( /^submit\./i.test(_evt) ) {
                        armSubmitLoading(
                            instance.$forms[$form.id] || $form,
                            loadingState.resolveTrigger($el, $target)
                        );
                    }

                    if (gina.events[_evt]) {
                        // #B294 — submit binding is TWO-STAGE and only the first stage is
                        // delegated. The native click proxy lives on the FORM (:8090) and
                        // survives any re-render; the listener that does the work is
                        // attached to the trigger NODE by `bindSubmitEl` (:8231). Because
                        // `gina.events` is a name -> id-STRING registry, the `submit.<id>`
                        // key outlives the node, so after an AJAX/popin re-render replaces
                        // the trigger this gate still passes: `cancelEvent` below suppresses
                        // the native submit and `triggerEvent` fires at a node that has no
                        // listener. The form does not even fall back to a normal submit, and
                        // nothing self-heals — `bindForm` latches `binded` (:8580) and is
                        // never re-entered on DOM replacement — so the trigger was
                        // permanently and silently dead.
                        // Re-bind the live node when its marker is absent. A clone cannot
                        // inherit the expando, so this fires exactly once per replacement
                        // and is a no-op on the normal path.
                        if ( $el && $el.__ginaSubmitBoundFor !== _evt ) {
                            bindSubmitEl(_evt, $el);
                        }
                        cancelEvent(event);

                        triggerEvent(gina, $el, _evt, event.detail);
                    } else if (
                        isCustomSubmit
                        && typeof(this.id) != 'undefined'
                        && this.id != ''
                        && typeof(gina.validator.$forms[this.id]) != 'undefined'
                    ) {
                        gina.validator.getFormById(this.id).submit();
                        cancelEvent(event);
                    }

                }
            }
        };
        var autofillProxyHandler = function(event) {
            // #B478 - a browser autofill (saved credentials, an address) lands
            // without a keystroke, and on Chrome without an `input`/`change`
            // either until a later user gesture, so the live check had nothing
            // to react to and the trigger kept its bind-time gated look on a
            // form the user could see was complete. The default stylesheet
            // (autofill.scss) gives every autofilled control - `:autofill` /
            // `:-webkit-autofill` - a 1ms keyframe named `gina-autofill-start`;
            // the fill therefore surfaces as this bubbling `animationstart`,
            // the one signal every native fill produces at fill time.
            //
            // Readable value: route it into the control's own live check as
            // the `change.<id>` it already registered - the field renders its
            // verdict and the whole-form pass syncs the trigger, exactly as a
            // typed value would. Withheld value (Chrome reads '' until the
            // gesture, measured on Chrome 152): re-derive the gate SILENTLY
            // instead - a field pass on '' would record `isRequired` and
            // render a false "required" error on a field the user can see is
            // populated.
            if ( !event || event.animationName !== 'gina-autofill-start' ) {
                return;
            }
            var $el = event.target;
            if ( !$el || !$el.id || !$el.form ) {
                return;
            }
            var _evt = 'change.' + $el.id;
            if ( typeof(gina.events[_evt]) == 'undefined' ) {
                return; // not a live-checked control
            }
            if ( isAutofillValueWithheld($el) ) {
                revalidateSilently( instance.$forms[$el.form.getAttribute('id')] );
                return;
            }
            triggerEvent(gina, $el, _evt, event.detail);
        };

        proceed = function () {
            var subEvent = null;
            // handle form reset
            subEvent = 'reset.'+$target.id;
            if ( typeof(gina.events[subEvent]) == 'undefined' ) {
                $form.boundListeners.push({ el: $target, evt: subEvent, fn:
                addListener(gina, $target, subEvent, function(e) {
                    e.preventDefault();

                    var _id             = e.currentTarget.id || e.target.id
                    var $form           = instance.$forms[_id];
                    resetFields($form, true);
                }) })
            }
            // Form-level proxies: capture bubbled events from in-tree controls.
            $form.boundListeners.push({ el: $target, evt: 'reset', fn:
            addListener(gina, $target, 'reset', resetProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'keydown', fn:
            addListener(gina, $target, 'keydown', keydownProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'keyup', fn:
            addListener(gina, $target, 'keyup', keyupProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'focusin', fn:
            addListener(gina, $target, 'focusin', focusinProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'focusout', fn:
            addListener(gina, $target, 'focusout', focusoutProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'change', fn:
            addListener(gina, $target, 'change', changeProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'click', fn:
            addListener(gina, $target, 'click', clickProxyHandler) });
            $form.boundListeners.push({ el: $target, evt: 'animationstart', fn:
            addListener(gina, $target, 'animationstart', autofillProxyHandler) }); // #B478
        }

        proceed();

        // [HTML5 form-reassociation support] Per-control listener attachment for
        // reassociated controls (form="X" pointing at $target but living outside
        // $target's DOM subtree). Native events on these controls bubble through
        // their actual ancestors, not through $target, so the form-level proxies
        // above never see them. Per-control listeners ensure the proxy logic runs.
        // Tracked on $form.reassociatedListeners for unbindForm cleanup.
        //
        // Skipped events:
        //  - 'reset': fires on the form directly when reset() is called or a reset
        //    button submits to the form, regardless of where the button lives. The
        //    form-level reset listener above captures this for both cases.
        //  - 'submit': fires on the form directly when submit() is called or a submit
        //    button submits. Same reasoning as reset.
        for (let _rIdx = 0, _rLen = $target.elements.length; _rIdx < _rLen; _rIdx++) {
            let $rEl = $target.elements[_rIdx];
            if (!$target.contains($rEl)) {
                addListener(gina, $rEl, 'keydown', keydownProxyHandler);
                $form.reassociatedListeners.push({ el: $rEl, evt: 'keydown', fn: keydownProxyHandler });
                addListener(gina, $rEl, 'keyup', keyupProxyHandler);
                $form.reassociatedListeners.push({ el: $rEl, evt: 'keyup', fn: keyupProxyHandler });
                addListener(gina, $rEl, 'focusin', focusinProxyHandler);
                $form.reassociatedListeners.push({ el: $rEl, evt: 'focusin', fn: focusinProxyHandler });
                addListener(gina, $rEl, 'focusout', focusoutProxyHandler);
                $form.reassociatedListeners.push({ el: $rEl, evt: 'focusout', fn: focusoutProxyHandler });
                addListener(gina, $rEl, 'change', changeProxyHandler);
                $form.reassociatedListeners.push({ el: $rEl, evt: 'change', fn: changeProxyHandler });
                addListener(gina, $rEl, 'click', clickProxyHandler);
                $form.reassociatedListeners.push({ el: $rEl, evt: 'click', fn: clickProxyHandler });
                addListener(gina, $rEl, 'animationstart', autofillProxyHandler); // #B478
                $form.reassociatedListeners.push({ el: $rEl, evt: 'animationstart', fn: autofillProxyHandler });
            }
        }





        evt = 'validate.' + _id;
        proceed = function () {
            // attach form submit event
            $form.boundListeners.push({ el: $target, evt: evt, fn:
            addListener(gina, $target, evt, function(event) {
                cancelEvent(event);

                //var result = event['detail'] || $form.eventData.error || $form.eventData.validation;
                var result = $form.eventData.error || $form.eventData.validation || event['detail'];
                // TODO - Since $form.eventData.error is cached, add a TTL to clear it and allow re $validator.send()
                handleErrorsDisplay(event['target'], result['fields']||result['error'], result['data']);

                var _id = event.target.getAttribute('id');

                if ( typeof(result['isValid']) != 'undefined' && result['isValid']() ) { // send if valid
                    // Experimental - inheritedData
                    // Inhertitance from previously posted form: merging datas with current form context
                    // TODO - Get the inhereted data from LMDB Database using the form CSRF
                    var inheritedData = instance.$forms[_id].target.getAttribute('data-gina-form-inherits-data') || null;
                    if (inheritedData) {
                        result['data'] = merge(result['data'],  JSON.parse(decodeURIComponent(inheritedData)) )
                    }
                    // now sending to server
                    if (instance.$forms[_id]) {
                        instance.$forms[_id].send(result['data']);
                    } else if ($form) { // just in case the form is being destroyed
                        $form.send(result['data']);
                    }
                } else {
                    // #B192 — release the submit latch. A rejected submit sends nothing, so it
                    // never reaches the XHR settle (`xhr.onreadystatechange`), which was the only
                    // other site clearing `isSubmitting`. Left latched, the live-check field
                    // listener hard-returns on every subsequent keystroke, `updateSubmitTriggerState`
                    // never runs again and the submit trigger keeps `aria-disabled="true"` +
                    // `gina-form-submit-disabled` until the page is reloaded — and because the flag
                    // lives on the `$forms[id]` object rather than a listener closure, it survives a
                    // full unbind/rebind too. This branch IS the terminal no-send outcome; the valid
                    // branch above deliberately keeps the latch until send() settles, which is what
                    // keeps live-check quiet during a real in-flight submit.
                    if ( instance.$forms[_id] ) {
                        instance.$forms[_id].isSubmitting = false;
                    }

                    // #B247 — release the trigger-scoped loading state. THIS is the path
                    // that stranded it: a rejected submit produces no request at all, so
                    // none of the XHR releases can ever run, and only the framework knows
                    // the submit was refused before it started. Left armed, the trigger
                    // stays visually loading until the page or popin is reloaded.
                    //
                    // Gated on nothing being in flight: a form can be submitted again
                    // while an earlier request is still running, and that later attempt
                    // may well be the one that fails validation. Releasing unconditionally
                    // would clear the state belonging to the request still in progress —
                    // whose own settle is what must release it.
                    var _loadingForm = instance.$forms[_id] || $form;
                    if ( !/^true$/i.test(_loadingForm.isSending) ) {
                        disarmSubmitLoading(_loadingForm);
                    }

                    // #A11Y1 (slice 3) — failed submit: move focus to the first invalid field so
                    // assistive tech announces it (accessible name + aria-invalid + the
                    // aria-errormessage text). DOM order; hidden / unfocusable fields are skipped.
                    var _a11yErrs = result['fields'] || result['error'];
                    if ( _a11yErrs ) {
                        var $a11yForm = event['target'];
                        // #B319 — same one-shot answer-focus exemption as
                        // focusFirstInvalidField: this focus delivers the
                        // answer, it is not the user editing the field.
                        isAnswerFocusInProgress = true;
                        try {
                            for (var _ai = 0, _aLen = $a11yForm.length; _ai < _aLen; ++_ai) {
                                var _aField = $a11yForm[_ai];
                                var _aName  = _aField.getAttribute('name');
                                if (
                                    _aName
                                    && typeof(_a11yErrs[_aName]) != 'undefined'
                                    && ( typeof(_a11yErrs[_aName].count) != 'function' || _a11yErrs[_aName].count() > 0 )
                                    && _aField.type != 'hidden'
                                    && typeof(_aField.focus) == 'function'
                                ) {
                                    _aField.focus();
                                    // #A11Y5 (V8) — kept in step with focusFirstInvalidField:
                                    // only stop once focus actually moved, since focus() is a
                                    // no-op on an unfocusable host that still passes the
                                    // typeof-function gate above.
                                    if ( typeof(document) === 'undefined' || !document || document.activeElement === _aField ) {
                                        // #B387 — same provenance record as focusFirstInvalidField.
                                        answerFocusHold = { formId: $a11yForm.getAttribute('id'), elName: _aName };
                                        break;
                                    }
                                }
                            }
                        } finally {
                            isAnswerFocusInProgress = false;
                        }
                    }
                }
            }) })
        }
        proceed();

        var bindSubmitEl = function (evt, $submit) {
            // attach submit events
            if ( !/^submit\./i.test(evt) ) {
                evt = 'submit.'+ evt;
            }
            //console.debug('attaching submit event: `'+  evt +'` on `'+ $submit.id + '` element for form `'+ $submit.form.id +'`');
            // #B294 — mark the node this listener is ACTUALLY attached to. Deliberately
            // a JS expando and NOT a `data-*` attribute: `cloneNode(true)` copies
            // attributes but not expandos (measured), so a re-rendered trigger arrives
            // carrying every attribute yet WITHOUT this marker. That asymmetry is what
            // makes it a reliable "is this the bound node?" test — and it is why the
            // inherited `dataset.ginaFormSubmitTriggerFor` cannot serve the same purpose.
            // Assigned after the `submit.` prefix is normalised above, so it holds the
            // same string `clickProxyHandler` compares against. Read at the :8037
            // dispatch gate.
            $submit.__ginaSubmitBoundFor = evt;
            $form.boundListeners.push({ el: $submit, evt: evt, fn:
            addListener(gina, $submit, evt, function(event) {
                // start validation
                cancelEvent(event);

                // #B332 belt — one submit cycle at a time per form. `isSubmitting`
                // latches below (before validate()) and is released on the XHR settle
                // AND on the rejected-validation branch (#B192), so a truthy read here
                // means a full cycle is still between click and settle: refuse the
                // re-entry (a re-click while a query rule's XHR is in flight, or a
                // residual duplicate listener on an older bundle) instead of racing
                // two concurrent cycles against the same form state.
                var _latchFormId = $target.getAttribute('id');
                if (
                    typeof(instance.$forms[_latchFormId]) != 'undefined'
                    && /^true$/i.test(instance.$forms[_latchFormId].isSubmitting)
                ) {
                    return;
                }

                // getting fields & values
                var $fields         = {}
                    , fields        = { '_length': 0 }
                    , id            = $target.getAttribute('id')
                    , rules         = ( typeof(instance.$forms[id]) != 'undefined' ) ? instance.$forms[id].rules : null
                    , name          = null
                    , value         = 0
                    , type          = null
                    , index         = { checkbox: 0, radio: 0 }
                    , isDisabled    = null
                ;


                // stop there if form has already been sent - anti spam
                // if (instance.$forms[id].sent) {
                //     return;
                // }

                // #B726 (gh#83 part 3) — a staged upload of this form still on the wire would post
                // its hidden fields empty: wait for it, then re-run this click, which collects them
                // again once filled. Placed before the latch below, so there is nothing to release.
                if ( holdSubmitForStagedUploads($target, function replayStagedUploadClick() { triggerEvent(gina, $submit, evt); }) ) {
                    return;
                }

                var validatorInfos = getFormValidationInfos($target, rules);
                fields  = validatorInfos.fields;
                $fields = validatorInfos.$fields;
                rules   = instance.$forms[id].rules;


                if ( fields['_length'] == 0 ) { // nothing to validate
                    delete fields['_length'];
                    var result = {
                        'error'     : [],
                        'isValid'   : function() { return true },
                        'data'      : formatData(fields)
                    };

                    triggerEvent(gina, $target, 'validate.' + _id, result)

                } else {
                    // update rule in case the current event is triggered outside the main sequence
                    // e.g.: form `id` attribute rewritten on the fly
                    // #B931 — the record's own copy first: that is where this form's checks and
                    // its binding wrote the state they derived from its markup (`exclude` on
                    // grouped fields, `isBoolean` on a boolean checkbox). Resolving by name read
                    // the registry object instead, which every form bound to the rule set used
                    // to share and which the copy no longer feeds. By name only when no record
                    // answers to the current id.
                    _id = $target.getAttribute('id');
                    var customRule = $target.getAttribute('data-gina-form-rule');

                    // was: if ( customRule ) { rule = getRuleObjByName(<the attribute, dotted>) } else { rule = getRuleObjByName(<_id, dotted>) }
                    if ( typeof(instance.$forms[_id]) != 'undefined' && typeof(instance.$forms[_id].rules) != 'undefined' ) {
                        rule = instance.$forms[_id].rules;
                    } else if ( customRule ) { // 'data-gina-form-rule'
                        rule = getRuleObjByName(customRule.replace(/\-|\//g, '.'))
                    } else {
                        rule = getRuleObjByName(_id.replace(/\-/g, '.'))
                    }
                    instance.$forms[id].isSubmitting = true;
                    instance.$forms[id].isSending = false;
                    var resetCountAtClick = instance.$forms[id].resetCount || 0;
                    validate($target, fields, $fields, rule, function onClickValidation(result){
                        if ( releaseSubmitRefusedAfterReset(instance.$forms[id], resetCountAtClick, result) ) {
                            return;
                        }
                        triggerEvent(gina, $target, 'validate.' + _id, result)
                    })
                }
            }) });
        } // EO bindSubmitEl


        // BO binding submit button
        var $submit         = null
            , $buttons      = []
            , $buttonsTMP   = []
            , linkId        = null
            , buttonId      = null
        ;
        // Owner-aware so reassociated submit buttons (<button form="X" type="submit">
        // outside $target's subtree) are bound to the correct form.
        $buttonsTMP = getOwnedElements($target, 'button');
        if ( $buttonsTMP.length > 0 ) {
            for (let b = 0, len = $buttonsTMP.length; b < len; ++b) {
                if ($buttonsTMP[b].type == 'submit') {
                    $buttons.push($buttonsTMP[b])
                }
            }
        }

        // binding links — DOM-tree only; <a> doesn't participate in HTMLFormControlsCollection
        $buttonsTMP = $target.getElementsByTagName('a');
        if ( $buttonsTMP.length > 0 ) {
            for (let b = 0, len = $buttonsTMP.length; b < len; ++b) {
                if ( $buttonsTMP[b].attributes.getNamedItem('data-gina-form-submit') ) {
                    $buttons.push($buttonsTMP[b])
                } else if (
                    !$buttonsTMP[b].getAttribute('id')
                    && !/gina\-popin/.test($buttonsTMP[b].className)
                    && !gina.popinIsBinded
                    && !/gina\-link/.test($buttonsTMP[b].className)
                ) { // will not be binded but will receive an id if not existing
                    linkId = 'link.'+ uuid();
                    $buttonsTMP[b].id = linkId;
                }
            }
        }

        //
        var onclickAttribute = null, isSubmitType = false;
        for (let b=0, len=$buttons.length; b<len; ++b) {

            $submit = $buttons[b];
            // retrieve submitTrigger
            if (
                /button/i.test($submit.tagName)
                && typeof($submit.type) != 'undefined'
                && /submit/i.test($submit.type)
                ||
                /a/i.test($submit.tagName)
                && typeof($submit.dataset.ginaFormSubmit) != 'undefined'
                && /^true$/i.test($submit.dataset.ginaFormSubmit)
                ||
                /a/i.test($submit.parentNode.tagName)
                && typeof($submit.parentNode.dataset.ginaFormSubmit) != 'undefined'
                && /^true$/i.test($submit.parentNode.dataset.ginaFormSubmit)
            ) {
                if ( /a/i.test($submit.parentNode.tagName) ) {
                    $submit = $submit.parentNode;
                }

                if ( typeof($submit.id) == 'undefined' || typeof($submit.id) != 'undefined' && $submit.id == "" ) {
                    $submit.id = 'click.'+uuid();
                    $submit.setAttribute('id', $submit.id);
                }

                if ( /a/i.test($submit.tagName) && typeof($submit.form) == 'undefined' ) {
                    $submit.form = { id: $form.id };
                    // $submit.form = $form;
                }

                /**if ( typeof(instance.$forms[$form.id].submitTrigger) != 'undefined' &&  $submit.form.id !== instance.$forms[$form.id].submitTrigger ) {
                    console.warn('Form `submitTrigger` is already defined for your form #'+ $submit.form.id +': cannot attach `'+$submit.id+'`');
                } else */
                if (
                    typeof($submit.dataset.ginaFormSubmitTriggerFor) == 'undefined'
                    && typeof(instance.$forms[$form.id]) != 'undefined'
                    && typeof(instance.$forms[$form.id].submitTrigger) == 'undefined'
                    && typeof($submit.form.id) != 'undefined'
                    && $form.id == $submit.form.id
                ) {
                    // console.debug('attaching submitTrigger: '+ $submit.id, ' \ form id: '+ $form.id);
                    instance.$forms[$form.id].submitTrigger = $form.submitTrigger = $submit.id || $submit.getAttribute('id');
                    // mark submitTrigger
                    $submit.dataset.ginaFormSubmitTriggerFor = $form.id;
                } // else, skipping
            }

            if ($submit.tagName == 'A') { // without this test, XHR callback is ignored
                //console.debug('a#$buttons ', $buttonsTMP[b]);
                onclickAttribute    = $submit.getAttribute('onclick');
                isSubmitType        = $submit.getAttribute('data-gina-form-submit');

                if ( !onclickAttribute && !isSubmitType) {
                    // [CSP] Suppress the default action via a click listener instead of an inline
                    // onclick="return false;" attribute (tripped CSP script-src-attr under nonce
                    // policies). A preventDefault-only listener sets event.defaultPrevented exactly
                    // as the inline handler did, so the form-level clickProxyHandler's
                    // `if (event.defaultPrevented) return` guard still short-circuits identically.
                    $form.boundListeners.push({ el: $submit, evt: 'click', fn:
                    addListener(gina, $submit, 'click', function(e) { e.preventDefault(); }) });
                }
                // (an existing onclick is left untouched, as before; the dead else-if append
                //  branch — it only mutated a local, never written back — was removed.)
            }

            if (!$submit['id']) {
                evt             = 'click.'+ uuid();
                $submit['id']   = evt;
                $submit.setAttribute( 'id', evt);
            } else {
                evt = $submit['id'];
            }

            // #B333 — the guard used to test `gina.events[evt]` where `evt` is the
            // BUTTON id (`click.<uuid>`), a key nothing ever writes: `bindSubmitEl`
            // registers under the NAMESPACED name (`submit.<id>`). The test was
            // therefore always true and every extra pass over the same button (the
            // id-less double-collection fixed in `getOwnedElements`, a re-bind path)
            // stacked one more live listener -> one more full validate()+send() cycle
            // per click. Test the key that actually gets registered, against the id
            // the registry stores. (A trigger REPLACED in the DOM keeps the registry
            // key but loses the expando marker — the #B294 click-time gate re-binds
            // that case; this guard only has to stop same-node re-binds.)
            // was:
            // if ( typeof(gina.events[evt]) == 'undefined' || gina.events[evt] != $submit.id ) {
            var _submitEvt = ( /^submit\./i.test(evt) ) ? evt : 'submit.'+ evt;
            if ( typeof(gina.events[_submitEvt]) == 'undefined' || gina.events[_submitEvt] != $submit.id ) {
                bindSubmitEl(evt, $submit);
            }

        }// BO binding submit button

        evt = 'submit';

        // submit proxy
        $form.boundListeners.push({ el: $target, evt: evt, fn:
        addListener(gina, $target, evt, function(e) {

            var $target             = e.target
                , id                = $target.getAttribute('id')
                , $formInstance     = instance.$forms[id]
                , isBinded          = $form.binded
            ;

            // #B308 — the disabled gate for USER GESTURES, with #B246's own predicate
            // read from the LIVE registered trigger, and #B246's own answer (cancel +
            // reveal). `e.isTrusted` scopes it: Enter-key submission and a wrapped-label
            // click (`<button type="submit"><span>`, whose click target has no `.type`
            // and so surfaces here instead of at the click proxy) arrive as trusted
            // submits; gina's own `triggerEvent` (`$forms[id].submit()`) dispatches an
            // untrusted CustomEvent and stays on the fresh-validate path below — a
            // programmatic submit is not operating the control, and the fresh pass is
            // the honest gate there. The reveal re-derives validity from live values,
            // so a stale marker heals and the NEXT gesture goes through.
            // Replaces the DOMParser innerHTML-copy guard below: the copy was blind to
            // the gate's marker (then `aria-disabled`, written by
            // updateSubmitTriggerState — since #B312 the gate marks its own
            // `data-gina-form-submit-gated` channel) while SIGHTED on a native `disabled` written
            // mid-dispatch by a double-submit guard — the exact attribute #B293 ruled
            // must not count on a real form control — so a wrapped-label trigger plus
            // a double-submit guard was a dead submit.
            // was:
            // // check submit trigger status
            // var submitTrigger = new DOMParser()
            //     .parseFromString($target.innerHTML, 'text/html')
            //     .getElementById($formInstance.submitTrigger);
            // // prevent submit if disabled
            // if ( submitTrigger && submitTrigger.disabled) {
            //     cancelEvent(e);
            // }
            if ($formInstance && e.isTrusted) {
                var $registeredTrigger = document.getElementById($formInstance.submitTrigger) || null;
                // #B346 — same carve-out as the click proxy's gate: when the ONLY
                // refusal reason is a query verdict still on the wire, refusing
                // here ate Enter-key and wrapped-label submits silently (nothing
                // committed to reveal). Let the pass run and wait for the settle;
                // every other refusal shape is unchanged.
                if (
                    isTriggerDisabled($registeredTrigger)
                    && !isAwaitingQueryVerdictOnly($registeredTrigger, $target, $formInstance)
                ) {
                    cancelEvent(e);
                    revealValidationState($formInstance);
                    return false;
                }
            }

            // prevent event to be triggered twice
            if ( typeof(e.defaultPrevented) != 'undefined' && e.defaultPrevented ) {
                return false;
            }

            // #B247 — a submit that never went through the click proxy still gets a
            // loading state: Enter inside a field, `form.submit()`, `$validator.submit()`,
            // and — less obviously — a click on a wrapped label such as
            // `<button type="submit"><span>Save</span></button>`, whose event.target is
            // the span (no `.type`), so the click proxy's submit branch never fires and
            // the event surfaces here instead. There is no clicked element on this path,
            // so the registered trigger is the best and only referent. Placed after the
            // disabled + defaultPrevented guards above, which both return first.
            // NB. the #B308 gesture gate above already cancelled any TRUSTED submit on
            // a marked trigger (#B346 excepted: a pending-verdict-only refusal now
            // proceeds, and the arm below covers it via the same carve-out), so this
            // skip otherwise guards the UNTRUSTED path: a programmatic submit on a
            // marked form runs the fresh validate pass below and must not flash the
            // trigger armed for the length of that pass.
            if ($formInstance) {
                var $loadingTrigger = document.getElementById($formInstance.submitTrigger);
                // #B346 — a pending-verdict bypass proceeds to a real cycle, so it
                // gets the loading state too (#B247 parity with the click proxy).
                if (
                    !isTriggerDisabled($loadingTrigger)
                    || isAwaitingQueryVerdictOnly($loadingTrigger, $target, $formInstance)
                ) {
                    armSubmitLoading($formInstance, $loadingTrigger);
                }
            }

            if (withRules || isBinded) {
                cancelEvent(e);
            }

            // #B726 (gh#83 part 3) — the same wait as the click door: a click inside the button,
            // Enter in a form with no submit button, `<input type=submit>`, requestSubmit() and
            // `$forms[id].submit()` all arrive here. Only once the native submit is cancelled above:
            // an earlier return would let the browser post the form itself.
            if ( (withRules || isBinded) && holdSubmitForStagedUploads($target, function replayStagedUploadSubmit() { triggerEvent(gina, $target, 'submit'); }) ) {
                return false;
            }


            // just collect data over forms
            // getting fields & values
            var $fields         = {}
                , fields        = { '_length': 0 }
                , rules         = ( typeof(gina.validator.$forms[id]) != 'undefined' ) ? gina.validator.$forms[id].rules : null
                , name          = null
                , value         = 0
                , type          = null
                , index         = { checkbox: 0, radio: 0 }
                , isDisabled    = null
            ;


            for (var i = 0, len = $target.length; i<len; ++i) {

                name        = $target[i].getAttribute('name');
                // NB.: If you still want to save the info and you main field is disabled;
                //      consider using an input type=hidden of validator rule `"exclude" : false`
                isDisabled  = $target[i].disabled || $target[i].getAttribute('disabled');
                isDisabled  = ( /disabled|true/i.test(isDisabled) ) ? true : false;

                if (!name) continue;
                if (isDisabled) continue;

                // checkbox or radio
                if ( typeof($target[i].type) != 'undefined' && $target[i].type == 'checkbox' && isBooleanCheckbox($target[i], (rules) ? rules[name] : null) ) {
                    // #49: boolean checkbox — the live `.checked` state IS the posted value
                    fields[name] = $target[i].checked;
                } else if ( typeof($target[i].type) != 'undefined' && $target[i].type == 'radio' || typeof($target[i].type) != 'undefined' && $target[i].type == 'checkbox' ) {

                    if ( $target[i].checked ) {
                        // if is boolean
                        if ( /^(true|false)$/.test($target[i].value) ) {
                            fields[name] = $target[i].value = (/^true$/.test($target[i].value)) ? true : false
                        } else {
                            fields[name] = $target[i].value
                        }

                    }  else if ( // force validator to pass `false` if boolean is required explicitly
                    rules
                    && typeof(rules[name]) != 'undefined'
                    && typeof (rules[name].isBoolean) != 'undefined' && $target[i].type == 'checkbox'
                    //&& typeof(rules[name].isRequired) != 'undefined'
                    && !/^(true|false)$/.test($target[i].value)
                    ) {
                        fields[name] = false;
                    } else if ( // #B221: same collection arm as getFormValidationInfos --
                        // an unchecked non-boolean radio group with a truthy isRequired
                        // is collected as an empty value so the submit-path validation
                        // can adjudicate it (see the twin arm there for the rationale).
                        // #B926 — and an unticked value-carrying checkbox whose own rule says
                        // isRequired, as there (« must be ticked »).
                        // was: $target[i].type == 'radio'
                        /^(radio|checkbox)$/i.test($target[i].type)
                        && rules
                        && typeof(rules[name]) != 'undefined'
                        && /^true$/i.test(rules[name].isRequired)
                        && typeof(rules[name].isBoolean) == 'undefined'
                        && typeof(fields[name]) == 'undefined'
                    ) {
                        fields[name] = '';
                    }

                } else if ( $target[i].type == 'file' && $target[i].getAttribute('data-gina-form-upload-action') ) {
                    // #B725 (gh#83 part 2) — a staged file input's `.value` is the browser
                    // placeholder `C:\fakepath\<name>`; its real data travels through the
                    // staged hidden fields, so keep it out of the XHR payload.
                    // #B1058 — a rule of the input judges the files it holds (getStagedUploadValue);
                    // validate() leaves that value out of the data. Without a value no rule ran:
                    // `isRequired` on a staged input refused nothing.
                    if ( rules && typeof(rules[name]) != 'undefined' ) {
                        fields[name] = getStagedUploadValue($target[i]);
                    }
                } else {
                    fields[name]    = $target[i].value;
                }



                $fields[name] = $target[i];
                // reset filed error data attributes
                $fields[name].setAttribute('data-gina-form-errors', '');

                //++fields['_length']
            }
            fields['_length'] = fields.count();


            if ( fields['_length'] == 0 ) { // nothing to validate

                delete fields['_length'];
                var result = {
                    'error'     : [],
                    'isValid'   : function() { return true },
                    'data'      : formatData(fields)
                };

                if ( typeof(gina.events['submit.' + id]) != 'undefined' ) { // if `on('submit', cb)` is binded
                    triggerEvent(gina, $target, 'submit.' + id, result);
                } else {
                    triggerEvent(gina, $target, 'validate.' + id, result);
                }

            } else {
                // update rule in case the current event is triggered outside the main sequence
                // e.g.: form `id` attribute rewritten on the fly
                // #B931 — the record's own copy first, by name only when no record answers to
                // the current id: see the click proxy above for the reason.
                var customRule = $target.getAttribute('data-gina-form-rule');

                // was: if ( customRule ) { rule = getRuleObjByName(<the attribute, dotted>) } else { rule = getRuleObjByName(<id, dotted>) }
                if ( $formInstance && typeof($formInstance.rules) != 'undefined' ) {
                    rule = $formInstance.rules;
                } else if ( customRule ) { // 'data-gina-form-rule'
                    rule = getRuleObjByName(customRule.replace(/\-|\//g, '.'))
                } else {
                    rule = getRuleObjByName(id.replace(/\-/g, '.'))
                }
                // #B346 — this pass may proceed while an async query verdict is
                // still on the wire: the pending-aware gate above lets a trusted
                // gesture through, and a programmatic submit() never consulted
                // the gate at all. An un-latched async pass STARVES — with the
                // query field not declared last, its waiter's completion resolves
                // to the needsGlobalReValidation display-only work and never runs
                // this callback. Latch exactly as bindSubmitEl does, so the
                // latched completion dispatches (#B342) — and mirror the #B332
                // belt for the window this pass now enters: one cycle at a time.
                // The owned-field scan mirrors isAwaitingQueryVerdictOnly's
                // (kept inline THERE — its body literals are pinned); trigger
                // marks and recorded errors are deliberately not consulted here,
                // because they do not affect LATCH soundness: an invalid pass
                // completes through the errors branch and releases via the
                // rejected-validation release, a clean pass through the latched
                // dispatch and the send release.
                var _pendingSel = '[data-gina-form-validator-query-pending]';
                var _formDomId = $target.id || ( typeof($target.getAttribute) == 'function' ? $target.getAttribute('id') : null );
                var _safeFormDomId = ( _formDomId && typeof(CSS) != 'undefined' && typeof(CSS.escape) == 'function' ) ? CSS.escape(_formDomId) : _formDomId;
                var _awaitsQueryVerdict = (
                    typeof($target.querySelector) == 'function' && $target.querySelector(_pendingSel)
                    || _safeFormDomId && document.querySelector('[form="'+ _safeFormDomId +'"]'+ _pendingSel)
                ) ? true : false;
                if (_awaitsQueryVerdict) {
                    if ( /^true$/i.test(instance.$forms[id].isSubmitting) ) {
                        return false;
                    }
                    instance.$forms[id].isSubmitting = true;
                    instance.$forms[id].isSending = false;
                }
                instance.$forms[id].isValidating = true;
                var resetCountAtSubmit = instance.$forms[id].resetCount || 0;
                validate($target, fields, $fields, rule, function onSubmitValidation(result){
                    instance.$forms[id].isValidating = false;
                    if ( releaseSubmitRefusedAfterReset(instance.$forms[id], resetCountAtSubmit, result) ) {
                        return;
                    }
                    // var isFormValid = result.isValid();
                    // if (isFormValid) {
                    //     //resetting error display
                    //     handleErrorsDisplay($target, {}, result.data);
                    // } else {
                        // handleErrorsDisplay($target, result.error, result.data);
                        if ( typeof(gina.events['submit.' + id]) != 'undefined' ) { // if `on('submit', cb)` is binded
                            // #B346 — a consumer's own `on('submit')` handler owns
                            // the rest of the cycle and may never reach send():
                            // the latch cannot ride this dispatch (a stopping
                            // handler would strand it — the #B342 lockout shape).
                            // False -> false when this pass never latched.
                            instance.$forms[id].isSubmitting = false;
                            triggerEvent(gina, $target, 'submit.' + id, result);
                        } else {
                            triggerEvent(gina, $target, 'validate.' + id, result);
                        }
                        return;
                    // }
                })
            }
        }) });



        instance.$forms[_id]['binded']  = true;
        // If Live check enabled, proceed to silent validation
        // #B176: same inside-test() `&&` defect as the change-handler gate —
        // an explicit "false" opt-out still ran THIS bind-time silent
        // validation pass (it did NOT enable text as-you-type; the three
        // registerForLiveChecking sites were already strict). Note this gate
        // also swallowed the `else if` below, which exists precisely to serve
        // the opted-out case: the trigger still ended enabled either way,
        // because updateSubmitTriggerState forces its show branch when
        // live-check is off. See the scope note at the sibling site.
        // was: if ( /^(true)$/i.test($form.target.dataset.ginaFormLiveCheckEnabled && $form.rules.count() > 0) ) {
        if ( /^(true)$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) && $form.rules.count() > 0 ) {
            console.debug('silent validation mode on');
            var validationInfo  = excludeWithheldAutofill(getFormValidationInfos($form.target, $form.rules)); // #B478
            var fields          = validationInfo.fields;
            var $fields         = validationInfo.$fields;
            validate($form.target, fields, $fields, $form.rules, function onSilentValidation(result){
                console.debug('silent validation result[isValid:'+result.isValid()+']: ', result);
                if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                    // update toolbar
                    if (!gina.forms.errors)
                        gina.forms.errors = {};

                    var objCallback = {
                        id      : _id,
                        errors  :  result.error //,
                        // we might also need to update rules in case of form ajax changes
                        // rules   : $form.rules,
                        // data    : result.data
                    };

                    window.ginaToolbar.update('forms', objCallback);
                }
                updateSubmitTriggerState( $form, result.isValid() );
            });
        }
        else if (!/^(true)$/i.test($form.target.dataset.ginaFormLiveCheckEnabled) ) {
            updateSubmitTriggerState( $form , true );
        }

    } // EO bindForm()

    /**
     * releaseSubmitRefusedAfterReset
     *
     * #B1037 — a submit that waited for its `query` verdict while the form was reset: a refusal judged
     * values that are gone, so it paints nothing and moves no focus on the restored form; only what the
     * refusal would have released is released. A valid verdict still sends: the user asked for those
     * values, and a script that submits then resets must not lose its request.
     *
     * @inner
     * @param {object} $formInstance - the form's record
     * @param {number} resetCountAtStart - the record's `resetCount` when the submit pass started
     * @param {object} result - the pass's result (`isValid()`)
     * @returns {boolean} true when the refusal was dropped: the caller stops there
     *
     * @example
     * if ( releaseSubmitRefusedAfterReset(instance.$forms[id], resetCountAtClick, result) ) { return; }
     */
    var releaseSubmitRefusedAfterReset = function($formInstance, resetCountAtStart, result) {
        if ( !$formInstance || ( $formInstance.resetCount || 0 ) == resetCountAtStart || result.isValid() ) {
            return false;
        }
        $formInstance.isSubmitting = false;
        if ( !/^true$/i.test($formInstance.isSending) ) {
            disarmSubmitLoading($formInstance);
        }
        return true;
    };

    /**
     * updateSubmitTriggerState
     *
     * Syncs a form's registered submit trigger with the live-check verdict:
     * while the form is invalid and live checking is on, the trigger is marked
     * `data-gina-form-submit-gated="true"` plus a styling class (#B312); both
     * marks are removed the moment the form validates. The marker is the
     * framework's OWN channel — the trigger carries no ARIA disabled claim,
     * because it stays genuinely operable: a click on a gated trigger is
     * answered by the display-only reveal (#B246) — or, when the only blocker
     * is a query verdict still on the wire, proceeds into a submit pass that
     * waits for the settle (#B346) — and `isValid()` remains the real send
     * gate.
     *
     * `aria-disabled` is deliberately neither written nor cleared here: an
     * authored mark belongs to the author (the gates enforce it, and nothing
     * here strips it), and the anchor in-flight lock's mark belongs to the
     * settle releases in `send()`.
     *
     * @param {object|HTMLFormElement} $formInstanceOrTarget - form instance, or its form target
     * @param {boolean|string} isFormValid - the fresh validity verdict
     *
     * @returns {void}
     *
     * @example
     * updateSubmitTriggerState(instance.$forms['checkout'], true);
     *
     * @inner
     */
    var updateSubmitTriggerState = function($formInstanceOrTarget, isFormValid) {
        //console.debug('submitTrigger[isFormValid='+ isFormValid +']: ', $formInstance.submitTrigger)
        var $formInstance = null; // #B176: was an implicit global (undeclared assignment)
        if ( $formInstanceOrTarget instanceof HTMLFormElement ) { //  is target DOMobject
            var id = $formInstanceOrTarget.getAttribute('id');
            $formInstance =  instance.$forms[id];
        } else {
            $formInstance = $formInstanceOrTarget;
        }
        //if (!$formInstance) return;


        if (
            typeof($formInstance.submitTrigger) == 'undefined'
            && /^(true)$/i.test($formInstance.target.dataset.ginaFormLiveCheckEnabled)
        ) {
            console.warn('This might be normal, so do not worry if this form is handled by your javascript: `'+ $formInstance.id +'`\nGina could not complete `updateSubmitTriggerState()`: `submitTrigger` might not be attached to form instance `'+ $formInstance.id +'`\nTo disable this warning, You just need to disable `Form Live Checking on your form by adding to your <form>: `data-gina-form-live-check-enabled=false``')
        } else if ( document.getElementById($formInstance.submitTrigger) ) {
            // Represent the "invalid + live-check-on" state with the framework's own
            // marker — `data-gina-form-submit-gated` + a class — INSTEAD of any
            // disabled vocabulary (#B312). A natively-disabled <button> emits no click
            // event at all, so the click could not be observed and the user would get
            // no feedback about WHY nothing happens; and an ARIA disabled claim would
            // be dishonest here — the control stays genuinely operable, keeping the
            // trigger focusable and perceivable, and clickProxyHandler answers its
            // clicks (#B246) with a display-only reveal: every invalid field is
            // rendered and the first is focused, while `isValid()` remains the real
            // send gate. `aria-disabled` is left to its two honest writers — markup or
            // script AUTHORS (the gates enforce an authored mark, and the show branch
            // never strips one) and the anchor in-flight lock in `send()` (armed and
            // released at the request boundary).
            // was (#B76, retired by #B312): the hide branch wrote an
            // `aria-disabled="true"` claim and the show branch removed it — one
            // attribute carrying the gate verdict, authored marks AND the in-flight
            // lock, a sharing whose collisions produced #B309/#B311/#B313.
            // Tag-agnostic: setAttribute/classList work for both <button> and <a> submit
            // triggers. The show branch KEEPS clearing native `disabled` so a trigger
            // rendered `disabled` in markup still enables on valid / when live-check is off.
            // The framework ships a default look for the gated state (see
            // loading-state.scss); consumers may override or extend via the
            // [data-gina-form-submit-gated="true"] / .gina-form-submit-disabled hooks.
            var $submitTrigger = document.getElementById($formInstance.submitTrigger);
            if (
                /^true$/i.test(isFormValid)
                ||
                !/^(true)$/i.test($formInstance.target.dataset.ginaFormLiveCheckEnabled)
            ) { // show submitTrigger
                $submitTrigger.disabled = false;
                $submitTrigger.removeAttribute('data-gina-form-submit-gated');
                $submitTrigger.classList.remove('gina-form-submit-disabled');
            } else { // hide submitTrigger (gated: marked not-ready, still operable)
                $submitTrigger.setAttribute('data-gina-form-submit-gated', 'true');
                $submitTrigger.classList.add('gina-form-submit-disabled');
            }
        }
    }

    /**
     * matchesAutofill
     *
     * Tells whether a control currently carries the browser's autofill state:
     * the `:autofill` pseudo-class (Firefox, and recent Chrome/Safari) or its
     * `:-webkit-autofill` alias (Chrome and Safari). Each selector is tried
     * under its own try/catch - an engine that does not implement one of them
     * throws from `matches()`, and that throw must never poison a live pass.
     *
     * @param {object} $el - form control (DOMObject)
     *
     * @returns {boolean} true when either autofill pseudo-class matches
     *
     * @example
     * matchesAutofill($passwordInput); // true right after the browser filled it
     *
     * @inner
     */
    var matchesAutofill = function($el) {
        if ( !$el || typeof($el.matches) != 'function' ) {
            return false;
        }
        var selectors = [':autofill', ':-webkit-autofill'];
        for (var s = 0; s < selectors.length; ++s) {
            try {
                if ( $el.matches(selectors[s]) ) {
                    return true;
                }
            } catch (unsupportedPseudoClassErr) {
                // this engine does not know that pseudo-class: try the next one
            }
        }
        return false;
    };

    /**
     * isAutofillValueWithheld
     *
     * #B478 - Chrome fills saved credentials VISIBLY but keeps the values
     * away from script until a trusted user gesture: the control matches
     * `:autofill`, the user sees it populated, and `.value` reads `''`
     * (measured on Chrome 152: both credential fields of a login form read
     * length 0 with `:-webkit-autofill` matching, until a click on the page
     * released them and fired a trusted keydown/input/change/keyup burst on
     * each). Validating such a field records `isRequired` against a value
     * the user can see is present: a false "required" verdict, and a gated
     * trigger on a form that is, to the user, complete.
     *
     * A field is "withheld" when it carries the autofill state AND reads
     * empty. Text-like controls only - a checkbox or radio never withholds.
     *
     * Exposed on the plugin instance as `gina.validator.isAutofillValueWithheld`
     * (#B341): the engine's `isRequired` consults it at submit time to render the
     * honest `isRequiredAutofill` label instead of the plain required one.
     *
     * @param {object} $el - form control (DOMObject)
     *
     * @returns {boolean} true when the browser filled the field but has not released its value yet
     *
     * @example
     * isAutofillValueWithheld($passwordInput); // true on Chrome before the first gesture
     *
     * @inner
     */
    var isAutofillValueWithheld = function($el) {
        if ( !$el || /^(radio|checkbox|file)$/i.test($el.type) ) {
            return false;
        }
        return ( $el.value === '' && matchesAutofill($el) );
    };

    /**
     * excludeWithheldAutofill
     *
     * #B478 - narrows a collected field set (the `getFormValidationInfos()`
     * shape) to the fields the browser has actually released: every control
     * `isAutofillValueWithheld()` reports is dropped from BOTH maps, so the
     * live-check layer never adjudicates a value it cannot read, and the
     * gate reflects what the user sees - a filled form - instead of an
     * `isRequired` failure on a visibly populated field.
     *
     * Used ONLY by the live-check passes: bind-time, the whole-form pass
     * behind every live event, the select pass, the display-only reveal and
     * the silent autofill pass. The submit passes keep the FULL collection on
     * purpose: `isValid()` stays the real send gate, so a value the browser
     * still withholds at click time fails `isRequired` there and the form
     * never posts an empty credential.
     *
     * @param {object} validationInfo - `{ fields, $fields, rules }` as returned by getFormValidationInfos()
     *
     * @returns {object} the same object, mutated in place (withheld fields removed, `_length` recomputed)
     *
     * @example
     * var infos = excludeWithheldAutofill(getFormValidationInfos($form, rules));
     * validate($form, infos.fields, infos.$fields, rules, onVerdict);
     *
     * @inner
     */
    var excludeWithheldAutofill = function(validationInfo) {
        if ( !validationInfo || !validationInfo.$fields || !validationInfo.fields ) {
            return validationInfo;
        }
        var dropped = 0;
        for (var name in validationInfo.$fields) {
            if ( isAutofillValueWithheld(validationInfo.$fields[name]) ) {
                delete validationInfo.$fields[name];
                delete validationInfo.fields[name];
                ++dropped;
            }
        }
        if ( dropped > 0 && typeof(validationInfo.fields['_length']) != 'undefined' ) {
            delete validationInfo.fields['_length'];
            validationInfo.fields['_length'] = validationInfo.fields.count() || 0;
        }
        return validationInfo;
    };

    /**
     * revalidateSilently
     *
     * #B478 - re-derives a live-checked form's gate from its CURRENT values
     * without rendering anything: collect (withheld autofill excluded),
     * validate, sync the submit trigger with the verdict. The bind-time
     * silent pass made callable, for the autofill signal on a control whose
     * value the browser has not released yet - there is nothing honest to
     * display for such a field, but the gate must stop counting it against
     * the user. A no-op for a form without live checking or without rules.
     *
     * @param {object} $formInstance - form instance record (`instance.$forms[id]`)
     *
     * @returns {void}
     *
     * @example
     * revalidateSilently(instance.$forms['checkout']);
     *
     * @inner
     */
    var revalidateSilently = function($formInstance) {
        if ( !$formInstance || !$formInstance.target || !$formInstance.rules ) {
            return;
        }
        if (
            !/^(true)$/i.test($formInstance.target.dataset.ginaFormLiveCheckEnabled)
            || $formInstance.rules.count() == 0
        ) {
            return;
        }
        var validationInfo = excludeWithheldAutofill(getFormValidationInfos($formInstance.target, $formInstance.rules));
        var onSilentAutofillValidation = function(result) {
            updateSubmitTriggerState($formInstance, result.isValid());
        };
        // #B1037 — a `query` verdict of this pass is neither stored nor painted either
        onSilentAutofillValidation.isSilentPass = true;
        validate($formInstance.target, validationInfo.fields, validationInfo.$fields, $formInstance.rules, onSilentAutofillValidation);
    };

    /**
     * isTriggerDisabled
     *
     * Tells whether a submit trigger must currently be refused. Three marks
     * count, each with one honest writer (#B312): `updateSubmitTriggerState()`
     * gates an invalid form's trigger with the framework's own
     * `data-gina-form-submit-gated="true"` channel; an AUTHORED
     * `aria-disabled="true"` counts and is never cleared by the framework —
     * an author's disabled claim is enforced, not second-guessed; and the
     * anchor in-flight lock marks `aria-disabled` for the request window. The
     * aria/native arms keep the same shape as the popin and link plugins' own
     * gates, so the three subsystems still agree on what an authored
     * "disabled" means for a trigger; the gated arm is validator-only.
     *
     * #B293 — the native `disabled` attribute counts ONLY on an element where
     * `disabled` is not a real IDL property. On a genuine form control the
     * browser already suppresses the click entirely (measured: a natively
     * disabled <button> delivers no click event to JS at all), so this gate
     * never even runs for one — which means the only way the native arm could
     * fire there was a listener setting the attribute DURING the dispatch. That
     * is exactly the shape of the near-universal double-submit guard
     * (`onclick -> this.setAttribute('disabled', …)`), which is bound to the
     * button and therefore runs before gina's delegated proxy reaches this
     * check. Accepting it killed the submit outright: `send()` never ran, the
     * consumer's own handler cleared the attribute again, and every subsequent
     * click repeated the cycle with nothing marked and a normal-looking button.
     * On an <a> or a custom element the browser enforces nothing, so there the
     * attribute is still the only honest signal and is still read.
     *
     * @param {object} $el - candidate trigger (DOMObject)
     *
     * @returns {boolean} true when the trigger's activation must be refused
     *
     * @example
     * isTriggerDisabled($button); // true while the trigger is gated, or carries an authored aria-disabled="true"
     *
     * @example
     * // <button disabled> never reaches here (the browser eats the click), and a
     * // `disabled` set mid-click by a double-submit guard is deliberately ignored
     * isTriggerDisabled($guardedButton); // false
     *
     * @inner
     */
    var isTriggerDisabled = function($el) {
        if ( !$el || typeof($el.getAttribute) != 'function' ) {
            return false;
        }
        // #B293: `disabled` is only meaningful where the browser does not enforce it.
        // was: $el.getAttribute('disabled') != null && $el.getAttribute('disabled') != 'false'
        var nativeCounts = !('disabled' in $el);
        return (
            nativeCounts
            && $el.getAttribute('disabled') != null && $el.getAttribute('disabled') != 'false'
            ||
            $el.getAttribute('aria-disabled') == 'true'
            ||
            $el.getAttribute('data-gina-form-submit-gated') == 'true'
        );
    };

    /**
     * isAwaitingQueryVerdictOnly
     *
     * Tells whether a refused submit trigger is refused ONLY because a `query`
     * verdict is still pending — the one state the #B246 gate misclassifies.
     *
     * #B346 — `updateSubmitTriggerState()` gates on a boolean (`isFormValid`)
     * over a state that is really tri-valued: valid, invalid with COMMITTED
     * errors, and VERDICT-PENDING (an async `query` XHR on the wire, so the
     * form has no verdict yet). The #B246 refuse-and-reveal answer is only
     * coherent for the middle state — with nothing committed there is nothing
     * to reveal, and the click died silently (measured: wake path fully
     * healthy, `isSubmitting` never latched, zero sends inside the round-trip
     * window; the window scales with query LATENCY, not typing speed). When
     * this returns true the proxy lets the click run the normal submit cycle:
     * the pass latches and arms its waiter, the engine's in-flight branch
     * declines to duplicate the XHR, the pending settle wakes the waiter, and
     * the latched completion dispatches (#B342) — the exact flow live-check-off
     * forms already run.
     *
     * Deliberately NARROW — every arm fails toward the shipped refusal:
     * - the framework's own gated mark must be the ONLY refusal reason; an
     *   AUTHORED `aria-disabled="true"` or a (non-IDL) native `disabled`
     *   keeps refusing (#B312 — an author's claim is enforced, not
     *   second-guessed);
     * - any COMMITTED error keeps refusing — refuse-and-reveal stays coherent
     *   when there is something to reveal. Committed means a SETTLED field's:
     *   the pending field itself may carry a provisional `query` entry staged
     *   by the same-value fast path while its verdict is on the wire, and a
     *   provisional entry is not a verdict (measured — counting it refused
     *   every window this helper exists to recognize);
     * - an owned field must actually carry the in-flight query marker
     *   (`data-gina-form-validator-query-pending`, set by the engine right
     *   before `xhr.send()` and cleared at both settle chokepoints), looked up
     *   inside the form AND among form-reassociated controls (`form="<id>"`).
     *
     * @param {object} $el - the clicked submit trigger (DOMObject)
     * @param {object} $formDom - the owning form element (DOMObject)
     * @param {object} [$formRecord] - the validator record (`instance.$forms[id]`)
     *
     * @returns {boolean} true when the only thing standing between the click
     *  and a verdict is a query still on the wire
     *
     * @example
     * // gated trigger, clean form, uniqueness query in flight -> the click waits for the verdict
     * isAwaitingQueryVerdictOnly($button, $form, instance.$forms[$form.id]); // true
     *
     * @example
     * // same window but a sibling field has a committed error -> shipped refuse-and-reveal stands
     * isAwaitingQueryVerdictOnly($button, $form, instance.$forms[$form.id]); // false
     *
     * @inner
     */
    var isAwaitingQueryVerdictOnly = function($el, $formDom, $formRecord) {
        if ( !$el || typeof($el.getAttribute) != 'function' || !$formDom || typeof($formDom.querySelector) != 'function' ) {
            return false;
        }
        // the gated mark must be present, and be the ONLY firing arm
        if ( $el.getAttribute('data-gina-form-submit-gated') != 'true' ) {
            return false;
        }
        var nativeCounts = !('disabled' in $el);
        if (
            nativeCounts
            && $el.getAttribute('disabled') != null && $el.getAttribute('disabled') != 'false'
            ||
            $el.getAttribute('aria-disabled') == 'true'
        ) {
            return false;
        }
        // a query verdict must actually be pending for an owned field — inside
        // the form, or a form-reassociated control (`form="<id>"`)
        var pendingSel = '[data-gina-form-validator-query-pending]';
        var _id = $formDom.id || ( typeof($formDom.getAttribute) == 'function' ? $formDom.getAttribute('id') : null );
        var _safeId = ( _id && typeof(CSS) != 'undefined' && typeof(CSS.escape) == 'function' ) ? CSS.escape(_id) : _id;
        var hasPending = (
            $formDom.querySelector(pendingSel)
            || _safeId && document.querySelector('[form="'+ _safeId +'"]'+ pendingSel)
        ) ? true : false;
        if (!hasPending) {
            return false;
        }
        // COMMITTED errors keep the shipped refuse-and-reveal — but committed
        // means a SETTLED field's verdict. Measured (#B346): while a query is
        // on the wire, the same-value fast path stages a provisional `query`
        // entry under the PENDING field's own key in `$formRecord.errors`, so
        // a bare `errors.count() > 0` reads the very state this helper exists
        // to recognize as "no verdict yet" and refuses every window. Count an
        // erroring field only when it is NOT itself awaiting the verdict.
        if ( $formRecord && typeof($formRecord.errors) != 'undefined' && $formRecord.errors ) {
            for (var _fieldName in $formRecord.errors) {
                if ( !$formRecord.errors.hasOwnProperty(_fieldName) ) {
                    continue;
                }
                var _fieldErrors = $formRecord.errors[_fieldName];
                var _isErroring = ( _fieldErrors && typeof(_fieldErrors.count) == 'function' )
                    ? _fieldErrors.count() > 0
                    : !!_fieldErrors;
                if (!_isErroring) {
                    continue;
                }
                var _safeName = ( typeof(CSS) != 'undefined' && typeof(CSS.escape) == 'function' ) ? CSS.escape(_fieldName) : _fieldName;
                var _erroringIsPending = (
                    $formDom.querySelector('[name="'+ _safeName +'"]'+ pendingSel)
                    || _safeId && document.querySelector('[form="'+ _safeId +'"][name="'+ _safeName +'"]'+ pendingSel)
                ) ? true : false;
                if (!_erroringIsPending) {
                    // a settled field carries a real verdict — there IS
                    // something to reveal, the shipped refusal stands
                    return false;
                }
            }
        }
        return true;
    };

    /**
     * focusFirstInvalidField
     *
     * Moves focus to the first field carrying an error, in DOM order, skipping
     * hidden and unfocusable controls (#A11Y1) so assistive tech announces the
     * accessible name + `aria-invalid` + the `aria-errormessage` text.
     *
     * NB. the `validate.<id>` guard keeps its own inline twin of this loop rather
     * than calling here. That is DELIBERATE: the inline shape is locked by source
     * pins in `test/core/validator-aria-invalid.test.js` (`_a11yErrs`, `_aField`),
     * so collapsing the two would break pins unrelated to #B246. Keep the two in
     * step if the focus rule ever changes — as #B319 did: both sites raise the
     * answer-focus exemption around their loop, so delivering the answer cannot
     * be mistaken for the user editing the field.
     *
     * @param {object} $form - form target (DOMObject), not the instance
     * @param {object} errors - error map keyed by field name
     *
     * @returns {boolean} true when a field was focused
     *
     * @example
     * focusFirstInvalidField($form, result['fields'] || result['error']);
     *
     * @inner
     */
    var focusFirstInvalidField = function($form, errors) {
        if ( !$form || !errors ) {
            return false;
        }
        // #B319 — raise the one-shot answer-focus exemption so the synchronous
        // `focusin` dispatched by `$field.focus()` below cannot re-enter the
        // live-check suppression and hide the message this answer just rendered.
        isAnswerFocusInProgress = true;
        try {
            for (var i = 0, len = $form.length; i < len; ++i) {
                var $field  = $form[i];
                var name    = $field.getAttribute('name');
                if (
                    name
                    && typeof(errors[name]) != 'undefined'
                    && ( typeof(errors[name].count) != 'function' || errors[name].count() > 0 )
                    && $field.type != 'hidden'
                    && typeof($field.focus) == 'function'
                ) {
                    $field.focus();
                    // #A11Y5 (V8) — `typeof focus == 'function'` is true for EVERY HTMLElement,
                    // a custom element with neither `tabindex` nor `delegatesFocus` included,
                    // whose focus() is a silent no-op (measured). Without confirming the move,
                    // the loop reported success and stopped on a control that never took focus,
                    // so a failed submit announced nothing. Confirming it is also what makes the
                    // "skips unfocusable controls" contract above true rather than aspirational.
                    if ( typeof(document) === 'undefined' || !document || document.activeElement === $field ) {
                        // #B387 — record the answer-placed focus so display
                        // refreshes firing after the one-shot window (async
                        // completion callers) can tell it from user focus.
                        answerFocusHold = { formId: $form.getAttribute('id'), elName: name };
                        return true;
                    }
                }
            }
            return false;
        } finally {
            isAnswerFocusInProgress = false;
        }
    };

    /**
     * revealValidationState
     *
     * Display-only validation pass, used when a DISABLED submit trigger is
     * clicked (#B246). It runs the same collect + validate chain the submit path
     * uses, but routes the result straight to the error renderer instead of
     * dispatching `validate.<id>` — so `bindSubmitEl`'s handler never runs, the
     * `isSubmitting` latch is never set and the `isValid()` send gate is never
     * reached. No request can start from this path by construction.
     *
     * The trigger state is re-synced from the fresh result, which also self-heals
     * a stale disabled marker on a form that has since become valid.
     *
     * @param {object} $formInstance - form instance (carries `.target` / `.rules`)
     *
     * @returns {void}
     *
     * @example
     * revealValidationState(instance.$forms['myForm']);
     *
     * @inner
     */
    var revealValidationState = function($formInstance) {
        if ( !$formInstance || !$formInstance.target ) {
            return;
        }
        var $target         = $formInstance.target;
        var validationInfo  = excludeWithheldAutofill(getFormValidationInfos($target, $formInstance.rules)); // #B478

        var onDisabledTriggerReveal = function(result) {
            var errors = result['fields'] || result['error'];
            handleErrorsDisplay($target, errors, result['data']);
            focusFirstInvalidField($target, errors);
            updateSubmitTriggerState($formInstance, result.isValid());
        };
        // #B348 — completion identity. A reveal pass is un-latched, writes
        // neither `isSubmitting` nor `isValidating`, and on a VALID form its
        // verdict is clean — so with the async `query` field not declared
        // last its waiter completion matched NO dispatch branch and this
        // callback silently never ran: the documented self-heal + gate
        // re-sync were dead on those forms. The marker rides the exact cb of
        // the exact pass (the engine's own `cb._data`/`cb._errors` property
        // idiom); the waiter's terminal-gated rescue branch consults it.
        onDisabledTriggerReveal.isRevealCompletion = true;
        validate($target, validationInfo.fields, validationInfo.$fields, $formInstance.rules, onDisabledTriggerReveal);
    };

    /**
     * getFormValidationInfos
     *
     * Collects a form's named, non-disabled controls into a name->value map
     * (`fields`) plus a name->DOM-handle map (`$fields`). Radio groups: a
     * checked member's value is collected by the boolean/legacy arms; an
     * unchecked non-boolean group whose rule declares a truthy `isRequired`
     * is collected as an empty string (#B221) so the rule engine can
     * adjudicate it; any other unchecked group stays absent (native parity;
     * boolean-declared groups are owned by the force-false arm). An unticked
     * value-carrying checkbox whose own rule declares a truthy `isRequired` is
     * collected as an empty string the same way (#B926): `isRequired` on it
     * means « must be ticked ». A boolean checkbox posts its live state instead.
     * A staged file input (`data-gina-form-upload-action`) never gives its own
     * value (#B725); when it has a rule it is collected with the names of the
     * files it holds, which validate() judges and leaves out of the data (#B1058).
     *
     * @param {object} $form - form target (DOMObject), not the instance
     * @param {object} [rules]
     * @param {boolean} [isOnResetMode=false] - resets hidden/text values to their defaults while walking
     *
     * @returns {object} { .fields, .$fields, .rules }
     */
    var getFormValidationInfos = function($form, rules, isOnResetMode) {
        // patching form reset
        if (typeof(isOnResetMode) == 'undefined') {
            isOnResetMode = false;
        }
        // getting fields & values
        var $fields         = {}
            , fields        = {}//{ '_length': 0 }
            , id            = $form.id || $form.getAttribute('id')
            , name          = null
            , value         = 0
            , type          = null
            , index         = { checkbox: 0, radio: 0 }
            , isDisabled    = null
        ;
        if ( typeof(rules) == 'undefined' ) {
            rules = ( typeof(instance.$forms[id].rules) != 'undefined' && instance.$forms[id].rules.count() > 0 ) ? instance.$forms[id].rules : null;
            if (!rules && typeof(gina.validator.$forms[id]) != 'undefined') {
                rules = gina.validator.$forms[id].rules
            }
        }

        // BO Parsing form elements
        for (var i = 0, len = $form.length; i<len; ++i) {
            if ( isOnResetMode ) {
                // reset form values
                switch ($form[i].tagName.toLowerCase()) {
                    case 'input':
                        if ( /^(hidden|text)$/i.test($form[i].type) ) {
                            $form[i].value = $form[i].defaultValue;
                        }
                        break;

                    default:
                        break;
                }
            }

            // retrieve submitTrigger
            if (
                /button/i.test($form[i].tagName)
                && typeof($form[i].type) != 'undefined'
                && /submit/i.test($form[i].type)
                ||
                /a/i.test($form[i].tagName)
                && typeof($form[i].dataset.ginaFormSubmit) != 'undefined'
                && /^true$/i.test($form[i].dataset.ginaFormSubmit)
            ) {
                if ( /a/i.test($form[i].tagName) && typeof($form[i].form) == 'undefined' ) {
                    $form[i].form = { id: id };
                }
                /**if ( typeof(instance.$forms[id].submitTrigger) != 'undefined' &&  $form[i].form.id !== instance.$forms[id].submitTrigger ) {
                    console.warn('Form `submitTrigger` is already defined for your form `#'+ $form[i].form.id +'`: cannot attach `'+$form[i].id+'`');
                } else */
                if (
                    typeof($form[i].dataset.ginaFormSubmitTriggerFor) == 'undefined'
                    && typeof(instance.$forms[id]) != 'undefined'
                    && typeof(instance.$forms[id].submitTrigger) == 'undefined'
                    && typeof($form[i].form.id) != 'undefined'
                    && id == $form[i].form.id
                ) {
                    instance.$forms[id].submitTrigger = $form[i].id || $form[i].getAttribute('id');
                    // mark submitTrigger
                    $form[i].dataset.ginaFormSubmitTriggerFor = id;
                }
                // else, skipping
            }

            name        = $form[i].getAttribute('name');
            // NB.: If you still want to save the info and you main field is disabled;
            //      consider using an input type=hidden of validator rule `"exclude" : false`
            isDisabled  = $form[i].disabled || $form[i].getAttribute('disabled');
            isDisabled  = ( /disabled|true/i.test(isDisabled) ) ? true : false;

            if (!name) continue;
            if (isDisabled) continue;

            // TODO - add switch cases against tagName (checkbox/radio)
            if (
                typeof($form[i].type) != 'undefined'
                && $form[i].type == 'radio'
                ||
                typeof($form[i].type) != 'undefined'
                && $form[i].type == 'checkbox' )
             {

                if ( $form[i].type == 'checkbox' && isBooleanCheckbox($form[i], (rules) ? rules[name] : null) ) {
                    // #49: boolean checkbox — the live `.checked` state IS the posted
                    // value; self-inject the isBoolean rule like the legacy path did
                    if (rules) {
                        if ( typeof(rules[name]) == 'undefined' ) {
                            rules[name] = { isBoolean: true };
                        } else if ( typeof(rules[name]) != 'undefined' && typeof(rules[name].isBoolean) == 'undefined' ) {
                            // forces it when field found in validation rules; isRequired is
                            // appended BEFORE isBoolean — rules run in key insertion order and
                            // the engine's isBoolean rescue only clears an isRequired error
                            // recorded before it (a boolean false otherwise reads as empty)
                            rules[name].isRequired = true;
                            rules[name].isBoolean = true;
                        }
                    }
                    fields[name] = $form[i].checked;
                } else if (
                    $form[i].checked
                    || typeof (rules[name]) == 'undefined'
                        && $form[i].value != 'undefined'
                        && /^(true|false)$/.test($form[i].value)
                    || !$form[i].checked
                        && typeof (rules[name]) != 'undefined'
                        //&& typeof (rules[name].isBoolean) != 'undefined' && /^true$/.test(rules[name].isBoolean)
                        //&& typeof (rules[name].isRequired) != 'undefined' && /^true$/.test(rules[name].isRequired)
                        && typeof (rules[name].isBoolean) != 'undefined'
                        && /^(true|false)$/.test($form[i].value)
                ) {
                    // if is boolean
                    if ( /^(true|false)$/.test($form[i].value) ) {

                        if ( typeof(rules[name]) == 'undefined' ) {
                            rules[name] = { isBoolean: true };
                        } else if ( typeof(rules[name]) != 'undefined' && typeof(rules[name].isBoolean) == 'undefined' ) {
                            // forces it when field found in validation rules; isRequired is
                            // appended BEFORE isBoolean — rules run in key insertion order and
                            // the engine's isBoolean rescue only clears an isRequired error
                            // recorded before it (a boolean false otherwise reads as empty)
                            rules[name].isRequired = true;
                            rules[name].isBoolean = true;
                        }

                        if ($form[i].type == 'radio') {
                            if ( typeof(rules[name]) == 'undefined' )
                                throw new Error('rule '+ name +' is not defined');

                            if (/^true$/.test(rules[name].isBoolean) && $form[i].checked ) {
                                fields[name] = (/^true$/.test($form[i].value)) ? true : false;
                            }
                        } else {
                            fields[name] = $form[i].value = (/^true$/.test($form[i].value)) ? true : false;
                        }

                    } else {
                        fields[name] = $form[i].value
                    }

                }  else if ( // force validator to pass `false` if boolean is required explicitly
                    rules
                    && typeof(rules[name]) != 'undefined'
                    && typeof(rules[name].isBoolean) != 'undefined'
                    && typeof(rules[name].isRequired) != 'undefined'
                    && !/^(true|false)$/.test($form[i].value)

                ) {
                    fields[name] = false;
                } else if ( // #B221: an unchecked non-boolean radio group with a
                    // declared truthy isRequired never entered `fields`, so no
                    // rule (isRequired above all) could adjudicate it -- and a
                    // radio-group-only form short-circuited the whole pass
                    // (fields count == 0 reads as nothing-to-validate). Collect
                    // it as an empty value so the engine's generic emptiness
                    // test fires. A checked member is always collected by the
                    // arms above; the already-collected guard keeps this arm
                    // from resetting it when an unchecked member iterates after
                    // the checked one. Groups with no rule, isRequired:false,
                    // or an isBoolean declaration keep the legacy
                    // absent-when-unchecked shape (boolean groups are owned by
                    // the force-false arm above; optional groups bypass on
                    // empty anyway, so their wire shape stays byte-identical).
                    // #B926 — an unticked value-carrying CHECKBOX whose own rule says
                    // isRequired is collected the same way: `isRequired` on it means
                    // « must be ticked » (several boxes under one name: at least one;
                    // distinct names: each), as it does for a radio group. A boolean box
                    // never reaches this arm (the isBooleanCheckbox arm above owns it), and
                    // an unticked box with no rule, `isRequired: false` or an `isBoolean`
                    // rule stays absent, as before. Until now no arm admitted the shape, so
                    // the form posted without the box and no rule judged it, on either side.
                    // was: $form[i].type == 'radio'
                    /^(radio|checkbox)$/i.test($form[i].type)
                    && rules
                    && typeof(rules[name]) != 'undefined'
                    && /^true$/i.test(rules[name].isRequired)
                    && typeof(rules[name].isBoolean) == 'undefined'
                    && typeof(fields[name]) == 'undefined'
                ) {
                    fields[name] = '';
                }

            } else if ( $form[i].type == 'file' && $form[i].getAttribute('data-gina-form-upload-action') ) {
                // #B725 (gh#83 part 2) — a staged file input's `.value` is the browser
                // placeholder `C:\fakepath\<name>`; its real data travels through the staged
                // hidden fields, so keep it out of the XHR payload. The element is still
                // registered in `$fields` below for any rule that inspects it.
                // #B1058 — a rule of the input judges the files it holds (getStagedUploadValue);
                // validate() leaves that value out of the data. Without a value no rule ran:
                // `isRequired` on a staged input refused nothing.
                if ( rules && typeof(rules[name]) != 'undefined' ) {
                    fields[name] = getStagedUploadValue($form[i]);
                }
            } else {
                fields[name] = $form[i].value;
            }

            if ( typeof($fields[name]) == 'undefined' ) {
                $fields[name] = $form[i];
                // reset filed error data attributes
                $fields[name].setAttribute('data-gina-form-errors', '');
            }

            //++fields['_length']
        }// EO Parsing form elements
        fields['_length'] = fields.count() || 0;

        return {
            '$fields'   : $fields,
            'fields'    : fields,
            'rules'     : rules
        }
    }

    /**
     * escapeForJsonString
     * Escapes a value for use INSIDE a JSON string literal: `"`, `\` and the
     * control characters U+0000 to U+001F, exactly what JSON requires and
     * nothing else, so a value carrying none of them comes back unchanged
     * (#B600). A lone surrogate is left as it is on purpose: it never broke a
     * parse, so escaping it would only change bytes. `form-validator.js`
     * carries the same function for the query-body splice.
     *
     * @inner
     * @param {*} value - coerced with `String()`
     * @returns {string} the escaped text, without surrounding quotes
     *
     * @example
     * escapeForJsonString('say "hi"'); // the text: say \"hi\"
     */
    var escapeForJsonString = function(value) {
        return String(value).replace(/[\u0000-\u001f"\\]/g, function(ch) {
            switch (ch) {
                case '"'  : return '\\"';
                case '\\' : return '\\\\';
                case '\b' : return '\\b';
                case '\f' : return '\\f';
                case '\n' : return '\\n';
                case '\r' : return '\\r';
                case '\t' : return '\\t';
                default   : return '\\u' + ('000' + ch.charCodeAt(0).toString(16)).slice(-4);
            }
        });
    }

    /**
     * quoteForDynamisedRules
     * Returns `value` as a quoted string operand, ready to splice into the
     * STRINGIFIED rule set that `getDynamisedRules` parses back (#B600). Two
     * levels of escaping: the inner one makes `"<value>"` a JSON string
     * literal, the operand `is()` decodes; the outer one embeds that literal in
     * the rule set's own JSON text. For a value with no `"`, `\` or control
     * character the result is exactly the historical `\"<value>\"` splice.
     *
     * @inner
     * @param {*} value - coerced with `String()`
     * @returns {string} the splice text
     *
     * @example
     * quoteForDynamisedRules('abc');   // the text: \"abc\"   (unchanged)
     * quoteForDynamisedRules('ab"cd'); // the text: \"ab\\\"cd\" (the rule set parses it to "ab\"cd")
     */
    var quoteForDynamisedRules = function(value) {
        return '\\"' + escapeForJsonString(escapeForJsonString(value)) + '\\"';
    }

    /**
     * getCastedValue
     * Returns the value to use for `fieldName` — raw for the engine to
     * adjudicate, or cast/quoted for dynamised-rules substitution.
     *
     * Plain mode (`formatFields`): numeric-rule comma normalisation only;
     * real booleans pass through as-is and every other value stays RAW — the
     * engine's own rules cast on acceptance (#B236).
     * Dynamised mode (`getDynamisedRules`): values are spliced into a
     * stringified condition, so a boolean-ruled field casts to an unquoted
     * boolean operand, an empty value becomes a quoted empty string, and
     * other strings are quoted.
     *
     * @inner
     * @param {object} ruleObj - parsed rules (quoted booleans unquoted)
     * @param {object} fields - collected field values (MUTATED: comma normalisation)
     * @param {string} fieldName
     * @param {boolean|string} [isOnDynamisedRulesMode] - truthy/`'true'` in dynamised mode
     * @returns {*} the raw, cast, or quoted value
     */
    var getCastedValue = function(ruleObj, fields, fieldName, isOnDynamisedRulesMode) {

        var isOnDynamisedRules = (
            typeof(isOnDynamisedRulesMode) != 'undefined'
            && /^true$/i.test(isOnDynamisedRulesMode)
        );

        if (
            // do not cast if no rule linked to the field
            typeof(ruleObj[fieldName]) == 'undefined'
            // do not cast if not defined or on error
            || /^(null|NaN|undefined|\s*)$/i.test(fields[fieldName])
        ) {
            // In dynamised-rules mode this value is spliced verbatim into a stringified
            // condition (e.g. `$a === $b`). An empty/whitespace value MUST become a quoted
            // empty string ("") so the condition stays a parseable binary comparison —
            // returning the raw empty value leaves a DANGLING operator (`"x" === `) that
            // `is()` then rejects, and the resulting throw aborts the whole-form validity
            // pass so the submit trigger never gets gated. Mirrors the sibling substitution
            // default in getDynamisedRules (`... : '\\"\\"'`). `null`/`undefined` stay raw:
            // they are already valid grammar operands, so only empty/whitespace needs quoting.
            if ( isOnDynamisedRules && /^\s*$/.test(fields[fieldName]) ) {
                return '\\"\\"';
            }
            return fields[fieldName]
        }

        if (
            /**typeof(ruleObj[fieldName].isBoolean) != 'undefined'
            || */typeof(ruleObj[fieldName].isNumber) != 'undefined'
            || typeof(ruleObj[fieldName].isInteger) != 'undefined'
            || typeof(ruleObj[fieldName].isFloat) != 'undefined'
            || typeof(ruleObj[fieldName].toFloat) != 'undefined'
            || typeof(ruleObj[fieldName].toInteger) != 'undefined'
        ) {

            if ( /\,/.test(fields[fieldName]) ) {
                fields[fieldName] = fields[fieldName].replace(/\,/g, '.').replace(/\s+/g, '');
            }
            // #B600 — in dynamised mode this value is spliced into the stringified rule
            // set, so only a NUMBER goes in raw: a numeric comparison must stay numeric,
            // and the condition grammar reads the space padding around it. Anything else
            // is spliced as an escaped string operand and compares as text; it all went
            // in raw, so a `"` or `\` typed into a number field broke the closing parse.
            if (
                isOnDynamisedRules
                && typeof(fields[fieldName]) != 'number'
                && typeof(fields[fieldName]) != 'boolean'
                && !/^ *-?\d+(?:\.\d+)? *$/.test(fields[fieldName])
            ) {
                return quoteForDynamisedRules(fields[fieldName]);
            }
            return fields[fieldName];
        }

        if ( typeof(fields[fieldName]) == 'boolean') {
            return fields[fieldName]
        // #B236 — the boolean pre-cast survives ONLY in dynamised-rules mode, where a
        // referenced isBoolean field must splice into a stringified condition as an
        // unquoted boolean operand (`$flag === true`). On the PLAIN pass it funneled
        // every value not matching the case-insensitive literal `true` to `false`
        // BEFORE the engine ran, so junk (and the HTML checkbox default `on`, and
        // the number 1) validated clean and persisted as `false` on the server auto
        // path. The engine is the single adjudicator now — the same contract the
        // routing requirements surface always enforced.
        // was: `} else if (ruleObj[fieldName].isBoolean) {`
        } else if (isOnDynamisedRules && ruleObj[fieldName].isBoolean) {
            return (/^true$/i.test(fields[fieldName])) ? true : false;
        }

        // #B600 — escaped inside its quotes (quoteForDynamisedRules); the value was
        // concatenated between them verbatim, so a `"`, `\` or control character in
        // it broke the closing parse of the whole rule set.
        return isOnDynamisedRules ? quoteForDynamisedRules(fields[fieldName]) : fields[fieldName];
    }

    /**
     * formatFields
     * Will cast values if needed
     *
     * @param {string|object} rules
     * @param {object} fields
     * @returns
     */
    var formatFields = function(rules, fields) {
        var ruleObj = null;
        if ( typeof(rules) != 'string') {
            rules = JSON.stringify(JSON.clone(rules))
        }
        ruleObj = JSON.parse(rules.replace(/\"(true|false)\"/gi, '$1'));

        for (let fName in fields) {
            fields[fName] = getCastedValue(ruleObj, fields, fName);
        }
        return fields;
    }

    /**
     * getDynamisedRules
     * Resolves every `$<field>` token of the STRINGIFIED rule set with that
     * field's value — cast through `getCastedValue` when the field carries a
     * rule, quoted through `quoteForDynamisedRules` otherwise — and parses the
     * result back. Under a live check on a single element the whole form's
     * fields are (re)collected first, since a condition may compare the element
     * with a sibling.
     *
     * One pass through the engine's tokenizer (#B603): the per-name loop that
     * preceded it re-scanned the whole rule set after every splice, so a value
     * holding `$<otherField>` was substituted a second time whenever that field
     * came later in the descending walk — and its DOM-fallback second loop
     * (#B234) could only ever act on a `$` a spliced value had carried in.
     *
     * @inner
     * @param {string} stringifiedRules - `JSON.stringify(rules)`
     * @param {object} fields - the collected field values (name -> value)
     * @param {object|null} $fields - the DOM handles (null on the server paths)
     * @param {boolean} isLiveCheckingOnASingleElement - a live check on one element
     * @returns {object} the rule set with every token resolved — or, should the
     *   result not parse, the rules as declared (the engine then resolves or
     *   fails closed)
     */
    var getDynamisedRules = function(stringifiedRules, fields, $fields, isLiveCheckingOnASingleElement) {

        // Because this could also be live check, if it is the case, we need all fields
        // of the current form rule for variables replacement/evaluation. Since live check is
        // meant to validate one field at the time, you could fall in a case where the current
        // field should be compared with another field of the same form.
        var ruleObj = JSON.parse(stringifiedRules.replace(/\"(true|false)\"/gi, '$1'));
        if (isLiveCheckingOnASingleElement) {
            var $currentForm    = $fields[Object.getOwnPropertyNames($fields)[0]].form;
            var vInfos          = getFormValidationInfos($currentForm, ruleObj);
            delete vInfos.fields._length;

            fields  = vInfos.fields;
            $fields = vInfos.$fields;
        }

        var arrFields = [], spliced = {};
        for (let field in fields) {
            arrFields.push(field);
        }
        // #B603 — the tokenizer picks the longest name and never scans a replacement
        // again; the resolver runs once per NAME (cast once, warn once).
        stringifiedRules = FormValidator.substituteFieldTokens(stringifiedRules, arrFields, function(field) {
            if ( typeof(spliced[field]) != 'undefined' ) {
                return spliced[field];
            }
            // default field value (#B600 — escaped inside its quotes, see quoteForDynamisedRules)
            let fieldValue = quoteForDynamisedRules(fields[field]);
            if ( typeof(ruleObj[field]) != 'undefined' ) {
                fieldValue = getCastedValue(ruleObj, fields, field, true);
            } else {
                console.warn('`'+field+'` is used in a dynamic rule without definition. This could lead to an evaluation error. Casting `'+field+'` to `string`.');
            }
            spliced[field] = fieldValue;
            return fieldValue;
        });

        // #B600 — a splice can no longer break this parse (every value is escaped), but
        // a failure here must never throw out of the validation pass: fall back to the
        // rules as declared, whose `$` references the engine's own is() substitution
        // then resolves or fails closed (the #B82 precedent: fail the field, never the pass).
        try {
            return JSON.parse(stringifiedRules);
        } catch (parseErr) {
            console.warn('[FormValidator] Could not parse the dynamised rules - validating against the rules as declared.\n(' + parseErr.message + ')');
            return ruleObj;
        }
    }


    /**
     * Validate form
     * @param {object} $formOrElement - ${form|element}.target (DOMObject)
     * @param {object} fields
     * @param {object} $fields
     * @param {object} rules - the rule set to apply. The pass works on a copy of it (#B885): a
     *   `_case_` application, an exclusion or a RegExp alias found during the pass never reaches
     *   the object the caller holds
     * @param {callback} cb - with `cb.isSilentPass` (#B1037) a `query` verdict is neither stored nor
     *   painted here, and the pass waits for the answer to its own value: the caller reads the result.
     *   With `cb.judgedQueries` (#B1039), a map of the fields whose `query` verdict is in: this pass does
     *   not ask them again. A `query` answer that arrives after the form went (its record dropped by
     *   `destroy()`, or the field moved out of its form) ends the pass there: `cb` is not called (#B1069)
     * @param {string} [culture] // #i18n — server form-body path only; forwarded to FormValidator
     */
    var validate = function($formOrElement, fields, $fields, rules, cb, culture) {

        delete fields['_length']; //cleaning

        var stringifiedRules = JSON.stringify(rules);
        fields = formatFields(stringifiedRules, fields);
        if ( /\$(.*)/.test(stringifiedRules) ) {
            // #B127 — `$fields` is null on the server paths (backendInit passes
            // validate($form, fields, null, rules, …)), so the unguarded
            // `$fields.count()` crashed the server pass for ANY `$`-bearing rule
            // set (plain `is` included) before the rules ever ran. A server pass
            // is a full-form pass by definition — never a single-element live-check.
            var isLiveCheckingOnASingleElement = (
                $fields
                && !/^form$/i.test($formOrElement.tagName)
                && $fields.count() == 1
                && /true/i.test($formOrElement.form.dataset.ginaFormLiveCheckEnabled)
            ) ? true : false;
            rules = getDynamisedRules(stringifiedRules, fields, $fields, isLiveCheckingOnASingleElement)
        } else {
            // #B885 — a pass works on its own copy of the rules, as the `$` branch above already
            // does (getDynamisedRules parses one from the string). forEachField writes into the
            // rule set it is handed: a matching `_case_` condition's rules over the field's own
            // (`rules[_r] = …`, three sites), `{ exclude: true }` over an unchecked optional
            // checkbox, a RegExp alias under the field's name — and merge() mutates its first
            // argument, the condition's own rule object. Written into the caller's object, those
            // outlived the pass: a case rule stayed applied after its driver changed back and the
            // form refused a valid submit; a checkbox ticked after a pass stayed excluded from the
            // data (#B913); and through the registry object the click and submit passes read,
            // one form's state reached another form bound to the same rule set. JSON.clone
            // copies plain objects and arrays and keeps anything else (a RegExp condition) by
            // reference.
            rules = JSON.clone(rules);
        }
        var id                  = null
            , evt               = null
            , data              = null
            , hasBeenValidated  = false
            , subLevelRules     = 0
            , rootFieldsCount   = fields.count()
            , hasParsedAllRules = false
            , $asyncField       = null
            , $asyncFieldId     = null
            , asyncEvt          = null
            , asyncCount        = 0
            // #B332 — fields THIS pass armed an `asyncCompleted.<id>` waiter for.
            // The arm guard used to consult the global `gina.events` registry, which
            // cannot tell "this pass already armed it" (legitimate skip — a rules
            // re-application within one pass) from "a CONCURRENT pass armed it"
            // (must NOT skip: zeroing `asyncCount` there made this pass complete on
            // a sync-only verdict and send() fired while the query XHR was in
            // flight). Pass-local by construction, so only the first case matches.
            , armedAsyncFields  = {}
            // #B1037 — the form's reset count when this pass started, read by the `query` waiter
            , resetCountAtPassStart = 0
        ;


        var re = null, flags = null, args = null;
        /**
         * Apply every rule declared for one field to the FormValidator instance `d`.
         *
         * Array-form rules (`isInList: [...]`) — except `is` / `is<N>`, whose
         * condition the engine resolves itself (#B603) — get their FIRST argument
         * scanned for `$`-prefixed tokens; a token resolving to a real field (a `d` key with a
         * defined `.value`) is substituted with that value, anything else stays
         * LITERAL (#B239 — the blind deref crashed on unknown names and spliced
         * "undefined" on engine-method-name collisions). Later elements are never
         * scanned. Cross-field refs inside array rules are consumed upstream by
         * getDynamisedRules (quoted — #B240), so in practice only leftover
         * non-field tokens reach the scan here.
         *
         * @inner
         * @param {string} field - field name (key into `rules`, `fields` and `d`)
         * @param {object} rules - parsed rule set for the whole form
         * @param {object} fields - collected field values
         * @returns {void} verdicts land on `d[field]` / `d.error`
         */
        var checkFieldAgainstRules = function(field, rules, fields) {
            // ignore field if used as a _case_field

            // looking for regexp aliases from rules
            if ( typeof (rules[field]) == 'undefined') {
                skipTest = false;
                // TODO - replace loop by checkForRuleAlias(rules, $el);
                for (var _r in rules) {
                    if (/^_comment$/i.test(_r)) continue;
                    if ( /^\//.test(_r) ) { // RegExp found
                        re      = _r.match(/\/(.*)\//).pop();
                        flags   = _r.replace('/'+ re +'/', '');
                        // fix escaping "[" & "]"
                        re      = re.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
                        re      = new RegExp(re, flags);
                        if ( re.test(field)  ) {
                            skipTest = true;
                            // create new entry
                            rules[field] = rules[_r];
                            break;
                        }
                    }
                }

                if ( typeof(rules[field]) == 'undefined' )
                    return;
            }

            var listedFields = Object.getOwnPropertyNames(rules) || [];
            var f = 0, fLen = listedFields.length;
            if (fLen > 0) {
                while (f < fLen) {
                    if (
                        typeof(rules[listedFields[f]].exclude) != 'undefined'
                        && /^true$/i.test(rules[listedFields[f]].exclude)
                    ) {
                        // remove from listedFields
                        listedFields.splice(f, 1);
                        fLen--;
                        f--;
                    }
                    f++;
                }
            }

            // check each field against rule
            for (var rule in rules[field]) {
                // #B127 — numbered `is` aliases (`is0`, `is1`, …) must be installed
                // BEFORE the function typecheck below: the installer requires the
                // `undefined` state the typecheck `continue`s on, so with the old
                // order (typecheck first) the installer was unreachable and every
                // `is<N>` rule key was silently skipped — client AND server. The
                // regex is anchored: the old unanchored alternative also matched
                // names like `is0abc`, which would inherit from a nonexistent base.
                // was (below the typecheck — unreachable):
                // if ( /^((is)\d+|is$)/.test(rule) && typeof(d[field][rule]) == 'undefined' ) { // is aliases
                if ( /^is\d+$/.test(rule) && typeof(d[field][rule]) == 'undefined' ) { // is aliases
                    d[field][rule] = function(){};
                    d[field][rule] = inherits(d[field][rule], d[field][ rule.replace(/\d+/, '') ]);
                    // #B138 — arm the alias handshake PER INVOCATION, not per install.
                    // The old install-time IIFE armed the shared `_currentValidatorAlias`
                    // slot ONCE (this install branch is gated once-per-instance), while
                    // form-validator's is() CONSUMES the slot with a delete on every
                    // call — so on any re-application against the same instance (a
                    // `conditions`/_case_ re-evaluation, forEachField recursion) the
                    // slot was empty: every numbered rule collapsed onto the shared key
                    // 'is', the last-declared rule overwrote its siblings there, and its
                    // message rendered TWICE (its own key + the collapsed 'is' key — the
                    // error-display loop has no message dedup). The wrapper re-arms the
                    // slot immediately before every delegation, so is<N> keys stay
                    // distinct on every application. Root resolution mirrors
                    // form-validator's _aliasRoot (browser window / server global).
                    // was:
                    // d[field][rule].setAlias = (function(alias) {
                    //     this._currentValidatorAlias = alias
                    // }(rule));
                    d[field][rule] = (function (aliasName, composed) {
                        return function () {
                            var _aliasRoot = ( typeof(window) != 'undefined' ) ? window : ( ( typeof(global) != 'undefined' ) ? global : null );
                            if (_aliasRoot) {
                                _aliasRoot._currentValidatorAlias = aliasName;
                            }
                            return composed.apply(this, arguments);
                        };
                    }(rule, d[field][rule]));
                }
                // skip when not processing rule function
                if ( typeof(d[field][rule]) != 'function' ) {
                    continue;
                }
                // check for rule params
                try {
                    if (Array.isArray(rules[field][rule])) { // has args
                        //convert array to arguments
                        args = JSON.clone(rules[field][rule]);
                        // #B603 — an `is` / `is<N>` condition is the ENGINE's to resolve
                        // (getDynamisedRules has already spliced every known field as a
                        // string literal, and is() resolves tokens outside literals only):
                        // this raw first-occurrence replace re-hit a `$<field>` a spliced
                        // VALUE carried in, so the two-argument `is` form mismatched on it.
                        if ( !/^is\d*$/.test(rule) && /\$[\-\w\[\]]*/.test(args[0]) ) {
                            var foundVariables = args[0].match(/\$[\-\w\[\]]*/g);
                            for (var v = 0, vLen = foundVariables.length; v < vLen; ++v) {
                                // #B239 — the deref used to be blind, throwing
                                // `TypeError: Cannot read properties of undefined` on
                                // BOTH paths for any token naming no field (`d` is the
                                // FormValidator field map on the client AND the server),
                                // and splicing the string "undefined" for a token whose
                                // name collides with an engine METHOD (isValid, toData —
                                // defined keys with no `.value`). A token that does not
                                // resolve to a real field now stays LITERAL, so strict
                                // comparison applies. Cross-field refs inside array
                                // rules remain owned by #B240 (upstream getDynamisedRules quoting).
                                // was: args[0] = args[0].replace( foundVariables[v], d[foundVariables[v].replace('$', '')].value )
                                var _refName = foundVariables[v].replace('$', '');
                                if (
                                    typeof(d[_refName]) == 'undefined'
                                    || typeof(d[_refName].value) == 'undefined'
                                ) {
                                    continue;
                                }
                                args[0] = args[0].replace( foundVariables[v], d[_refName].value );
                            }
                        }
                        d[field][rule].apply(d[field], args);
                    } else {
                        // query rule case
                        if ( /^query$/.test(rule) ) {
                            // #B1039 — the pass a clean verdict starts (below) does not ask again a field
                            // whose verdict is in: it would answer at once, and its clean verdict would
                            // start the same pass, with no end.
                            if ( cb && cb.judgedQueries && cb.judgedQueries[field] ) {
                                continue;
                            }
                            $asyncField     = $fields[field];
                            $asyncFieldId   = $asyncField.getAttribute('id');
                            asyncEvt        = 'asyncCompleted.'+ $asyncFieldId;

                            var triggeredCount = 0, eventTriggered = false;
                            // #B332 — the arm guard is PASS-LOCAL now (see `armedAsyncFields`
                            // at the declaration block). The old registry test saw only that
                            // SOME pass had armed the field: when that pass was a concurrent
                            // one (a duplicate submit listener — #B333, a re-click while the
                            // query XHR was in flight, a live-check cycle beside a submit),
                            // this pass zeroed ITS OWN pending-async counter and returned —
                            // so its terminal block completed on the sync-only verdict, the
                            // `validate.<id>` valid branch ran, and `send()` fired ~200ms
                            // BEFORE the query answered (the "email already registered" error
                            // rendered after the POST had already left). A foreign waiter must
                            // not starve this pass of its own wake-up: waiters stack per pass
                            // (each self-detaches on first fire below) and the ENGINE dedups
                            // the wire via `ginaFormValidatorQueryPending` — no duplicate XHR.
                            // was:
                            // if ( typeof(gina.events[asyncEvt]) != 'undefined' ) {
                            //     console.debug('event `'+ asyncEvt +'` already added');
                            //     asyncCount = 0;
                            //     return;
                            // }
                            if ( typeof(armedAsyncFields[$asyncFieldId]) != 'undefined' ) {
                                console.debug('event `'+ asyncEvt +'` already armed by this pass');
                                continue;
                            }
                            armedAsyncFields[$asyncFieldId] = true;
                            ++asyncCount;
                            //console.debug('Adding listner '+asyncEvt);
                            addListener(gina, $asyncField, asyncEvt, function onasyncCompleted(event) {
                                event.preventDefault();
                                // #B1037 — the answer to another value (the request of an earlier pass; each
                                // settle wakes every waiter of the field). A silent pass has no later pass to
                                // correct it: it waits for the answer to its own value. The engine lowercases
                                // the value it answers for.
                                if (
                                    cb && cb.isSilentPass
                                    && event.detail && d[field]
                                    && String(event.detail.value).toLowerCase() != String(d[field].value).toLowerCase()
                                ) {
                                    return;
                                }
                                // #B332/#B334 — one settle per waiter. Waiters stack per pass
                                // now, so each must consume exactly one wake-up and leave the
                                // node: the registry-only `removeListener` in the completion
                                // block below carries no fn ref (a DOM no-op — it only deletes
                                // the `gina.events` key), and a stale un-latched waiter used to
                                // re-enter on every later settle of the same field, replaying a
                                // finished pass's completion against a live one.
                                event.currentTarget.removeEventListener(event.type, onasyncCompleted, false);

                                triggeredCount++;
                                --asyncCount;
                                // is this the last rule ?
                                var _rulesArr = Object.getOwnPropertyNames(rules[field]);
                                if (_rulesArr[_rulesArr.length-1] == rule) {
                                    hasParsedAllRules = true;
                                }

                                var _asyncEvt = 'asyncCompleted.' + event.target.getAttribute('id');
                                if ( /true/.test(eventTriggered) ) {
                                    // console.debug('already triggered !\nasyncCount: '+ asyncCount +'\nhasParsedAllRules: '+hasParsedAllRules );
                                    return;
                                }

                                d[field] = event.detail;

                                // retrieve current form
                                var $currentForm = $formOrElement;
                                if ( !/^form$/i.test($formOrElement.tagName) ) {
                                    $currentForm  = $formOrElement.form;
                                }
                                // #B1069 — the answer came after its form went: `destroy()` dropped the record, or
                                // the field left the form. The waiter has consumed its wake-up above; the pass ends
                                // here, with nothing stored, painted or handed to its caller (reading the record threw).
                                if ( !$currentForm || typeof(instance.$forms[$currentForm.getAttribute('id')]) == 'undefined' ) {
                                    return;
                                }
                                var formId      = $currentForm.getAttribute('id');
                                var isFormValid = null;
                                // #B1037 — the form was reset since this pass started, so the value it
                                // judged is gone: nothing of this verdict is stored, painted or given to
                                // the gate. The pass still completes for its caller.
                                var isStaleVerdict = ( instance.$forms[formId].resetCount || 0 ) != resetCountAtPassStart;
                                // A silent pass (the one of a reset) stores and paints nothing either; its
                                // caller reads the result. A flag on the callback, as `isRevealCompletion`
                                // is: it lives and dies with the pass, so it cannot stay up.
                                var isDisplayHeld = isStaleVerdict || !!( cb && cb.isSilentPass );

                                if (
                                    hasParsedAllRules
                                    && asyncCount <= 0
                                    && !eventTriggered
                                ) {
                                    eventTriggered = true;

                                    // removing listner to revalidate with another context
                                    //console.debug('removing listner '+ _asyncEvt +'\nasyncCount: '+ asyncCount +'\nhasParsedAllRules: '+hasParsedAllRules + '\neventTriggered: '+ eventTriggered);
                                    removeListener(gina, event.target, _asyncEvt);

                                    cb._data = d['toData']();
                                    // #B337 — the completion payload must carry the WHOLE pass's
                                    // verdict, not the query field's slice. On a full-form submit
                                    // pass `d` holds every field, and scoping to `field` starved
                                    // the `validate.<id>` handler of every OTHER invalid field:
                                    // their errors were adjudicated (DOM attributes set) but never
                                    // rendered on the submit path, and the #A11Y1 first-invalid
                                    // focus loop could only ever land on the query field. It also
                                    // inverted the query-passes-but-another-field-invalid scene:
                                    // the scoped set read empty, the early-return branch was
                                    // skipped, and the validated dispatch went out with NO errors
                                    // at all. On a single-element live-check pass `d` holds one
                                    // field, so the no-arg call is byte-equivalent there — the
                                    // touched-field-only DISPLAY below keeps its `field` argument,
                                    // which is the live-check contract (§4c). The validated
                                    // listener's own fallback was already `d.getErrors()` no-arg.
                                    // was: cb._errors = d['getErrors'](field);
                                    cb._errors = d['getErrors']();
                                    // console.debug('query callbakc triggered ', cb._errors, '\nisValidating: ', instance.$forms[formId].isValidating);
                                    // update instance form errors
                                    if ( cb._errors && cb._errors.count() > 0) {
                                        if ( typeof(instance.$forms[formId].errors) == 'undefined' ) {
                                            instance.$forms[formId].errors = {}
                                        }
                                        // Fixed on 2025-03-16
                                        if ( typeof(cb._errors[field]) != 'undefined' && !isDisplayHeld ) {
                                            instance.$forms[formId].errors[field] = cb._errors[field];
                                        }
                                        console.debug('[A] Refreshing warning/error on field '+ field);
                                        if (
                                            !isDisplayHeld
                                            && (
                                                !isFormValid && /^true|false$/i.test(instance.$forms[formId].isValidating)
                                                || d[field].target.value != ''
                                            )
                                        ) {
                                            refreshWarning($allFields[field]);
                                            handleErrorsDisplay($currentForm, cb._errors, cb._data, field);
                                            updateSubmitTriggerState( $currentForm, isFormValid);
                                        }

                                        if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                                            // update toolbar
                                            if (!gina.forms.errors) {
                                                gina.forms.errors = {};
                                            }

                                            var objCallback = {
                                                id      : formId,
                                                errors  :  instance.$forms[formId].errors || {}
                                            };

                                            window.ginaToolbar.update('forms', objCallback);
                                        }


                                        // #B334 — dispatch where THIS pass's listener actually
                                        // sits: $formOrElement (the form on a full-form pass —
                                        // identical to $currentForm there — but the ELEMENT on
                                        // a single-element pass, whose listener could never
                                        // hear a form-dispatched event: bubbling goes up, not
                                        // down; it still bubbles up THROUGH the form so
                                        // consumer `on('validated')` bindings keep hearing it).
                                        // was: triggerEvent(gina, $currentForm, 'validated.' + formId, cb);
                                        triggerEvent(gina, $formOrElement, 'validated.' + formId, cb);
                                        return;
                                    }
                                }

                                // #B342 — a SUBMIT pass has exactly ONE legitimate completer: this
                                // waiter (post-#B338 the terminal block runs while asyncCount is
                                // still > 0, so it can never dispatch for an async pass). On a
                                // CLEAN pass the errors>0 branch above is skipped, and both
                                // branches below are conditional — last-field matches only when
                                // the query field happens to be declared last in the rule set
                                // (minus `exclude:true` splices), and the live-check branch needs
                                // `isValidating`, which a submit pass does not set. A clean submit
                                // whose query field was NOT last exited this block having
                                // dispatched NOTHING: `cb` starved, `validate.<id>` never fired,
                                // no send ever left, and the #B332 `isSubmitting` latch stranded —
                                // gating every later click until reload (measured live on a
                                // consumer login form: value present, every field clean, click
                                // swallowed). Pre-arc this hole was MASKED by the very bugs
                                // #B332/#B333 removed: the duplicate pass's premature sync-only
                                // completion was the accidental completer. A latched form means
                                // this completion belongs to the submit cycle (live-check passes
                                // hard-return while the latch is held), so dispatch it — display
                                // work belongs to the `validate.<id>` handler's send/reject
                                // branches, same as the errors>0 dispatch above.
                                // #B346 note: waiters ARMED before the latch — live-check
                                // passes mid-window, the reveal's own pass — also wake through
                                // this branch once a pending-window gesture latches; each such
                                // dispatch carries THAT waiter's own pass cb, and the #B334
                                // own-pass listener filtering keeps every completion with its
                                // own pass. NEW live-check passes still hard-return on the
                                // latch.
                                if ( /^true$/i.test(instance.$forms[formId].isSubmitting) ) {
                                    triggerEvent(gina, $formOrElement, 'validated.' + formId, cb);
                                    return;
                                }

                                // is this the last or the only field to be validated ?
                                var needsGlobalReValidation = false;
                                if ( listedFields.length == 1 || listedFields[listedFields.length-1] == field) {
                                    // trigger end of validation
                                    // console.debug(field +' is the last element to be validated for formId: '+ formId, cb._errors, instance.$forms[formId].errors);
                                    isFormValid = ( cb._errors.count() > 0 ) ? false : true;
                                    // #B295 — `cb._errors` is `d.getErrors(field)`, which
                                    // form-validator.js scopes to a SINGLE field, so the flag
                                    // above means "this field passed", never "the form is
                                    // valid". Everything below is guarded on `!isFormValid`,
                                    // so a form that has just become valid got NO update at
                                    // all: `updateSubmitTriggerState` was never called and the
                                    // bind-time `aria-disabled` marker survived on a valid
                                    // form, while `$forms[id].errors` kept listing the field.
                                    // That was cosmetic until #B246 made the click gate read
                                    // the marker — then the first click after the query
                                    // settles is silently eaten.
                                    // Hand the verdict to the fresh whole-form pass below,
                                    // exactly as the not-last-field branch already does. It is
                                    // the only source that can be trusted here: measured with
                                    // another field left invalid, that pass reports its error
                                    // while both the field-scoped `cb._errors` AND the in-pass
                                    // `d.getErrors()` report none — so deciding from either of
                                    // those would enable the trigger on an invalid form.
                                    if (isFormValid) {
                                        needsGlobalReValidation = true;
                                    }
                                    if (!isFormValid && /^true|false$/i.test(instance.$forms[formId].isValidating) && !isDisplayHeld) {
                                        console.debug('[1] Should update error display now ', cb._errors);
                                        instance.$forms[formId].errors = merge(cb._errors, instance.$forms[formId].errors);
                                        refreshWarning($allFields[field]);
                                        handleErrorsDisplay($currentForm, cb._errors, cb._data, field);
                                        updateSubmitTriggerState( $currentForm, isFormValid);
                                    }
                                    // #B334 — same retarget as the completion branch above.
                                    // was: triggerEvent(gina, $currentForm, 'validated.' + formId, cb);
                                    triggerEvent(gina, $formOrElement, 'validated.' + formId, cb);
                                }
                                // just update warning state
                                else if (/^true$/i.test(instance.$forms[formId].isValidating) && listedFields.length > 1 && listedFields[listedFields.length-1] != field ) {
                                    //console.debug(field +' is NOT the last element to be validated for formId: '+ formId);
                                    needsGlobalReValidation = true;
                                }
                                // #B348 — the reveal's rescue: a TERMINAL completion
                                // (same condition as the errors>0 block above — the
                                // guard is what stops a multi-query-field early wake,
                                // where the first waiter fires at asyncCount 1)
                                // carrying the reveal's completion identity, that
                                // matched none of the branches above, must dispatch
                                // its own pass or `onDisabledTriggerReveal` starves:
                                // clean verdict + un-latched + not live-check +
                                // query-not-last fell through EVERY branch, the gate
                                // marker never re-synced, and a fully valid form ate
                                // every later click. Chained LAST so every
                                // previously-working shape (terminal errors>0, #B342
                                // latch, last-field, live-check display-only) stays
                                // byte-identical; an un-latched programmatic submit
                                // (#B347) carries no marker and is deliberately
                                // unaffected — its fix is gated on its own repro.
                                else if (
                                    hasParsedAllRules
                                    && asyncCount <= 0
                                    && cb && cb.isRevealCompletion
                                ) {
                                    triggerEvent(gina, $formOrElement, 'validated.' + formId, cb);
                                }

                                // #B1037 — a stale verdict starts no pass, and leaves the flag that pass's end
                                // would have put down
                                if (isStaleVerdict && needsGlobalReValidation) {
                                    instance.$forms[formId].isValidating = false;
                                }
                                if (isStaleVerdict) {
                                    needsGlobalReValidation = false;
                                }

                                if (needsGlobalReValidation) {
                                    // #B1039 — this arm leaves its field in the pass's input, and a `_case_`
                                    // driver stays there whatever its rules (#B230). The field has to stay: a
                                    // driver's entry is its case value, and without it a radio group reads its
                                    // first radio, whichever is checked. So the pass is told not to ask it again.
                                    // A copy per pass, since each `query` field of a form starts a chain of its
                                    // own; the set only grows along a chain, so the chain ends.
                                    var judgedQueries = ( cb && cb.judgedQueries ) ? JSON.clone(cb.judgedQueries) : {};
                                    judgedQueries[field] = true;
                                    var onSilentQueryGlobalLiveValidation = function(gResult){
                                        instance.$forms[formId].isValidating = false;
                                        // console.debug('['+ formId +'] onSilentQueryGlobalLiveValidation: '+ gResult.isValid(), gResult);
                                        isFormValid = gResult.isValid();
                                        if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                                            // update toolbar
                                            if (!gina.forms.errors)
                                                gina.forms.errors = {};

                                            var objCallback = {
                                                id      : formId,
                                                errors  :  gResult.error || {}
                                            };

                                            window.ginaToolbar.update('forms', objCallback);
                                        }

                                        if ( !isDisplayHeld ) {
                                            handleErrorsDisplay($currentForm, gResult.error, gResult.data, field);
                                        }
                                        updateSubmitTriggerState( $currentForm, isFormValid);
                                    };
                                    onSilentQueryGlobalLiveValidation.isSilentPass = isDisplayHeld;
                                    onSilentQueryGlobalLiveValidation.judgedQueries = judgedQueries;
                                    validate($currentForm, allFields, $allFields, rules, onSilentQueryGlobalLiveValidation);
                                }

                            });

                            d[field][rule](rules[field][rule]);
                            continue;
                        }
                        // normal rule case
                        else {
                            d[field][rule](rules[field][rule]);
                        }
                    }

                    delete fields[field];

                } catch (err) {
                    if (rule == 'conditions') {
                        throw new Error('[ ginaFormValidator ] could not evaluate `' + field + '->' + rule + '()` where `conditions` must be a `collection` (Array)\nStack:\n' + err)
                    } else {
                        throw new Error('[ ginaFormValidator ] could not evaluate `' + field + '->' + rule + '()`\nStack:\n' + err)
                    }
                }
            }
        }


        //console.debug(fields, $fields);
        var d = null;//FormValidator instance
        var fieldErrorsAttributes = {}, isSingleElement = false;
        if (isGFFCtx) { // Live check if frontend only for now
            // form case
            if ( /^form$/i.test($formOrElement.tagName) ) {
                id = $formOrElement.getAttribute('id');
                evt = 'validated.' + id;
                instance.$forms[id].fields = fields;
                // clear existing errors
                if ( typeof($formOrElement.eventData) != 'undefined' && typeof($formOrElement.eventData.error) != 'undefined' ) {
                    delete $formOrElement.eventData.error
                }
                d = new FormValidator(fields, $fields, xhrOptions);
            }
            // single element case
            else {
                isSingleElement = true;
                id = $formOrElement.form.getAttribute('id') || $formOrElement.form.target.getAttribute('id');

                evt = 'validated.' + id;
                instance.$forms[id].fields = fields;
                d = new FormValidator(fields, $fields, xhrOptions, instance.$forms[id].fieldsSet);
            }
            resetCountAtPassStart = instance.$forms[id].resetCount || 0;
        } else {
            d = new FormValidator(fields, null, xhrOptions, undefined, culture);
        }


        var allFields = null;
        var $allFields = null;
        if (!isSingleElement) {
            allFields   = JSON.clone(fields);
            $allFields  = $fields;
        } else {
            // TODO - Get cached infos
            var formId = $formOrElement.form.getAttribute('id');
            var formAllInfos = getFormValidationInfos(instance.$forms[formId].target, instance.$forms[formId].rules, false);
            allFields   = formatFields(JSON.stringify(instance.$forms[formId].rules), JSON.clone(formAllInfos.fields));
            $allFields  = formAllInfos.$fields;
        }

        var allRules = ( typeof(rules) !=  'undefined' ) ? JSON.clone(rules) : {};
        /**
         * Adjudicate the collected fields of one pass against `rules`, applying the `_case_`
         * conditions on the way; a driver's matching condition recurses with that condition's
         * own rules. It writes into `rules` (a matching condition's rules over a field's own,
         * `{ exclude: true }` over a disabled checkbox or an unticked value-carrying one whose
         * rule says isRequired: false), which is why validate() hands it a copy (#B885). An
         * unticked boolean checkbox keeps its own rule and posts `false` (#B916). A radio or
         * checkbox group that a matching condition requires and the pass never collected is
         * entered as '' and adjudicated once (#B914). Every condition of a block is matched
         * against its driver's value (#B920); a `case` written `/pattern/flags` is a regular
         * expression tested against that value (#B918).
         *
         * @inner
         * @param {object} $formOrElement - the form, or the element of a single-element pass
         * @param {object} allFields - every collected value of the form; the drivers' values are read here
         * @param {object} allRules - the pass-entry copy of the rules, unchanged by a recursion
         * @param {object} fields - the collected values this level walks
         * @param {object} $fields - the controls by name (a group's first member); null on the server path
         * @param {object} rules - the rules this level applies (a condition's own rules inside a recursion)
         * @param {function} [cb] - the pass callback, dispatched with `validated.<id>`
         * @param {number} i - recursion depth, 0 at the top level
         * @returns {{isValid: function, error: object, data: object}|undefined} the result, when the
         *   last level runs with no callback
         */
        var forEachField = function($formOrElement, allFields, allRules, fields, $fields, rules, cb, i) {


            var hasCase = false, isInCase = null, conditions = null;
            var caseValue = null, caseType = null;
            var localRules = null, caseName = null;
            var localRuleObj = null, skipTest = null;
            var localFieldType  = null;
            var caseValueBackup = null; // #B229 — see the `caseName == field` arm below
            var baseValueBackup = null; // #B230 — see the base-rule restore below
            var caseRegExp      = null; // #B918 — see getCaseRegExp and the condition filter below
            var caseRegExpKeyNames = null; // #B921 — see expandCaseRegExpKeys and the direct-case loop below

            /**
             * expandCaseRegExpKeys
             * #B921 — gives each control a RegExp KEY of a `_case_` condition's `rules` matches
             * (`"/^item[/": { isRequired: true }`) a literal key of its own in that condition, holding a
             * copy of the key's rules, so the condition applies to it as it does to a field it names, in
             * every block position and for every case shape. The condition scan below skips a key that
             * names no control (`!$fields[_r]`), so a RegExp key was skipped there, and only the
             * direct-case recursion of a driver that is not the last `_case_` key expanded it: a RegExp
             * key applied only when its block was not the last. The key is read as a top-level RegExp
             * key is (`checkForRuleAlias`): `[` and `]` literal, the flags kept. A literal key of the
             * condition wins, then the first RegExp key that matches; the block's driver is left out;
             * a pattern the engine rejects warns and is skipped. It writes into `levelRules`, which is
             * the pass's own copy (#B885), once per level, and returns the names it added, which the
             * direct-case loop below skips because its own RegExp branch covers them, as before.
             * Without controls (the server path) nothing is added. Declared here, inside forEachField,
             * so the function stays self-contained.
             *
             * @inner
             * @param {object} levelRules - the rules this level applies (written in place)
             * @param {object} $levelFields - the controls by name; null on the server path
             * @returns {object} the names added, keyed `<_case_ key>|<condition index>`, then by name
             *
             * @example
             * // levelRules: { _case_kind: { conditions: [{ case: 'pro', rules: { '/^item[/': { isRequired: true } } }] } }
             * // controls: item[0][amount], item[1][amount], kind
             * expandCaseRegExpKeys(levelRules, $fields);
             * // -> { '_case_kind|0': { 'item[0][amount]': true, 'item[1][amount]': true } }, and the condition's
             * //    rules now also hold 'item[0][amount]' and 'item[1][amount]', each { isRequired: true }
             */
            var expandCaseRegExpKeys = function(levelRules, $levelFields) {
                var added = {};
                // a copy of plain rule data (objects and arrays); anything else is kept as it is
                var copyRuleValue = function(value) {
                    var copy = null, k = null;
                    if ( Array.isArray(value) ) {
                        copy = [];
                        for (k = 0; k < value.length; ++k) {
                            copy[k] = copyRuleValue(value[k]);
                        }
                        return copy;
                    }
                    if ( value && typeof(value) == 'object' && Object.prototype.toString.call(value) == '[object Object]' ) {
                        copy = {};
                        for (k in value) {
                            if ( Object.prototype.hasOwnProperty.call(value, k) ) {
                                copy[k] = copyRuleValue(value[k]);
                            }
                        }
                        return copy;
                    }
                    return value;
                };
                if ( !levelRules || typeof(levelRules) != 'object' || !$levelFields ) {
                    return added;
                }
                for (var ck in levelRules) {
                    if ( !/^\_case\_/.test(ck) || !levelRules[ck] || !Array.isArray(levelRules[ck].conditions) ) continue;
                    var driver = ck.replace(/^\_case\_/, '');
                    for (var ci = 0, ciLen = levelRules[ck].conditions.length; ci < ciLen; ++ci) {
                        var condRules = ( levelRules[ck].conditions[ci] ) ? levelRules[ck].conditions[ci].rules : null;
                        if ( !condRules || typeof(condRules) != 'object' ) continue;
                        var keys = Object.keys(condRules);
                        for (var ki = 0, kiLen = keys.length; ki < kiLen; ++ki) {
                            if ( !/^\//.test(keys[ki]) ) continue;
                            var keyRe = null;
                            try {
                                var keyPattern = keys[ki].match(/\/(.*)\//).pop();
                                keyRe = new RegExp(keyPattern.replace(/\[/g, '\\[').replace(/\]/g, '\\]'), keys[ki].replace('/'+ keyPattern +'/', ''));
                            } catch (err) {
                                console.warn('[ ginaFormValidator ] the rule key `'+ keys[ki] +'` of `'+ ck +'` cannot be read as a regular expression ('+ err.message +'): it is skipped');
                                continue;
                            }
                            for (var name in $levelFields) {
                                keyRe.lastIndex = 0;
                                if ( name == driver || typeof(condRules[name]) != 'undefined' || !keyRe.test(name) ) continue;
                                condRules[name] = copyRuleValue(condRules[keys[ki]]);
                                if ( !added[ck +'|'+ ci] ) {
                                    added[ck +'|'+ ci] = {};
                                }
                                added[ck +'|'+ ci][name] = true;
                            }
                        }
                    }
                }
                return added;
            };

            /**
             * isStagedUploadControl
             * #B1095 — whether a control is a staged file input: a file input that names its staging
             * action (`data-gina-form-upload-action`), as the collectors and the terminal exclusion test
             * it. Declared here, inside forEachField, so the function stays self-contained.
             *
             * @inner
             * @param {object} $control - a control of the form, or undefined
             * @returns {boolean} true for a staged file input
             *
             * @example
             * isStagedUploadControl($fields['avatar']); // true for <input type="file" data-gina-form-upload-action="/media/stage">
             */
            var isStagedUploadControl = function($control) {
                return !!(
                    $control
                    && $control.type == 'file'
                    && typeof($control.getAttribute) == 'function'
                    && $control.getAttribute('data-gina-form-upload-action')
                );
            };

            /**
             * stagedUploadValueOf
             * #B1095 — the value a rule of a staged file input judges, as the collectors give it
             * (getStagedUploadValue, which forEachField cannot call: the suites that lift forEachField
             * pass it only the names it uses): the names of the files the input holds, its entries
             * (`customFiles`) then a selection still staging (`pendingFiles`), joined with ', ', or ''
             * when it holds none. Declared here, inside forEachField, so the function stays self-contained.
             *
             * @inner
             * @param {object} $control - the staged file input
             * @returns {string} the names of the files it holds, or ''
             *
             * @example
             * stagedUploadValueOf($fields['avatar']); // 'me.png' once a file is staged, '' after its reset
             */
            var stagedUploadValueOf = function($control) {
                var names = [], list = null;
                for (var l = 0; l < 2; ++l) {
                    list = ( l == 0 ) ? $control.customFiles : $control.pendingFiles;
                    if ( !list ) {
                        continue;
                    }
                    for (var e = 0, eLen = list.length; e < eLen; ++e) {
                        if ( list[e] && list[e].name ) {
                            names.push(list[e].name);
                        }
                    }
                }
                return names.join(', ');
            };

            /**
             * getCaseRegExp
             * #B918 — reads a condition's `case` written `/pattern/flags` (e.g. `"/^individual$/"`)
             * and returns the regular expression it describes; any other `case` (a value, an Array of
             * values, a string without a closing slash) returns null and is compared as a value. The
             * pattern is taken as written: unlike a RegExp rule KEY, whose square brackets are escaped
             * because it matches field names such as `items[0]`, a case pattern matches the driver's
             * value, so `[ab]` stays a character class. A pattern the browser rejects warns and
             * returns null, so it is compared as a value, as every slash-delimited case was before.
             * Declared here, inside forEachField, so the function stays self-contained.
             *
             * @inner
             * @param {*} caseDef - a condition's `case`
             * @returns {RegExp|null} the regular expression, or null when `caseDef` is not one
             *
             * @example
             * getCaseRegExp('/^(a|b)$/i').test('A'); // true
             * getCaseRegExp('a');                    // null: compared as a value
             */
            var getCaseRegExp = function(caseDef) {
                if ( typeof(caseDef) != 'string' ) {
                    return null;
                }
                var m = caseDef.match(/^\/(.*)\/([a-z]*)$/);
                if ( !m ) {
                    return null;
                }
                try {
                    return new RegExp(m[1], m[2]);
                } catch (err) {
                    console.warn('[ ginaFormValidator ] the `_case_` condition `'+ caseDef +'` is not a valid regular expression ('+ err.message +'): it is compared as a value');
                    return null;
                }
            };

            //console.debug('parsing ', fields, $fields, rules);
            if ( typeof(rules) != 'undefined' ) {

                // #B921 — see expandCaseRegExpKeys
                caseRegExpKeyNames = expandCaseRegExpKeys(rules, $fields);

                for (var field in fields) {

                    // `$fields` is null on the server auto path (backendInit), and a rule
                    // field can be absent from the client collection: guard the DOM read.
                    localFieldType = ( $fields && typeof($fields[field]) != 'undefined' )
                        ? $fields[field].getAttribute('type')
                        : null;

                    if ( isGFFCtx && typeof($fields[field]) == 'undefined' ) {
                        //throw new Error('field `'+ field +'` found for your form rule ('+ $formOrElement.id +'), but not found in $field collection.\nPlease, check your HTML or remove `'+ field +'` declaration from your rule.')
                        console.warn('field `'+ field +'` found for your form rule ('+ $formOrElement.id +'), but not found in $field collection.\nPlease, check your HTML or remove `'+ field +'` declaration from your rule if this is a mistake.');
                        continue;
                    }
                    // 2021-01-17: fixing exclude default override for `data-gina-form-element-group`
                    if (
                        isGFFCtx
                        && $fields[field].getAttribute('data-gina-form-element-group')
                        && typeof(rules[field]) != 'undefined'
                        && typeof(rules[field].exclude) != 'undefined'
                        && rules[field].exclude
                        && !$fields[field].disabled
                    ) {
                        rules[field].exclude = false;
                    }

                    hasCase = ( typeof(rules['_case_' + field]) != 'undefined' ) ? true : false;
                    isInCase = false;


                    if (
                        isGFFCtx
                        && $fields[field].tagName.toLowerCase() == 'input'
                        && /^(checkbox)$/i.test(localFieldType)
                    ) {
                        // #B916: an unticked boolean checkbox keeps its own rule, so it posts its
                        // live state, `false` (#49). Only a disabled box, or an unticked value-carrying
                        // one whose rule says isRequired: false, is left out of the data.
                        if (
                            !$fields[field].checked
                                && typeof(rules[field]) != 'undefined'
                                && typeof(rules[field].isRequired) != 'undefined'
                                && /^(false)$/i.test(rules[field].isRequired)
                                && !isBooleanCheckbox($fields[field], rules[field])
                            ||
                            $fields[field].disabled
                        ) {
                            rules[field] = {
                                exclude: true
                            }

                        } else if ( /**^(checkbox)$/i.test(localFieldType) && */!$fields[field].checked && typeof(rules[field]) == 'undefined' ) {
                            continue;
                        }
                    }
                    else if (
                        isGFFCtx
                        && $fields[field].tagName.toLowerCase() == 'input'
                        && /^(radio)$/i.test(localFieldType)
                    ) {
                        console.debug('Radio: ', $fields[field].id, $fields[field].checked, $fields[field].value)
                    }




                    for (var c in rules) {
                        if (!/^\_case\_/.test(c) ) continue;
                        if ( typeof(rules[c].conditions) == 'undefined' || Array.isArray(rules[c].conditions) && !rules[c].conditions.length ) continue;
                        if ( typeof(rules[c].conditions[0].rules) == 'undefined' ) continue;


                        // enter cases conditions
                        if (
                            typeof(rules[c].conditions) != 'undefined'
                            && Array.isArray(rules[c].conditions)
                        ) {
                            caseName = c.replace('_case_', '');
                            // if case exists but case field not existing
                            if ( typeof($allFields[caseName]) == 'undefined' ) {
                                console.warn('Found case `'+ c +'` but field `'+ caseName +'` is misssing in the dom.\n You should add `'+ caseName +'` element to your form in order to allow Validator to process this case.');
                                continue
                            }

                            // depending on the case value, replace/merge original rule with condition rule
                            if ( typeof(allFields[caseName]) == 'undefined' ) {
                                //allFields[caseName] =  $fields[c.replace(/^\_case\_/, '')].value
                                allFields[caseName] =  $allFields[caseName].value
                            }
                            // Watch changes in case the value is modified
                            // A mutation observer was previously defined in case of hidden field when value has been mutated with javascript
                            // Ref.: liveCheck; look for comment `// Adding observer for hidden fileds`
                            /**
                            let caseEvent = 'change._case_' + caseName;
                            if ( typeof(gina.events[caseEvent]) == 'undefined' ) {

                                var redefineRulingContext = function($el, rules, c) {
                                    var _caseName = $el.name;
                                    if ( allFields[_caseName] != $el.value ) {
                                        console.debug('case `'+ _caseName +'` is changing from ', allFields[_caseName], ' to ', $el.value );

                                        if ( typeof(fields) == 'undefined') {
                                            var fields = {};
                                        }
                                        var _val = $el.value;
                                        if ( /^(true|false)$/i.test(_val) ) {
                                            _val = (/^(true)$/i.test(_val)) ? true : false;
                                        }
                                        if ( /^\d+$/.test(_val) ) {
                                            _val = parseInt(_val);
                                        }
                                        // Saving case current value
                                        allFields[_caseName] = fields[_caseName] = _val;

                                        // rebind & restart validation in silent mode
                                        var $_form = $el.form;
                                        if ($_form) {
                                            // backup `originalRules` in order to avoid override
                                            var formInstance = instance['$forms'][$_form.id];
                                            var customRules = {};
                                            var caseRules = {};
                                            var _conditions = [];
                                            if ( typeof(formInstance.originaRules) == 'undefined' ) {
                                                formInstance.originaRules = JSON.clone(rules);
                                            } else {
                                                //customRules = merge(rules, formInstance.originaRules);
                                                //customRules = JSON.clone(formInstance.originaRules);
                                                caseRules = JSON.clone(formInstance.originaRules);
                                            }
                                            //var customRules = JSON.clone(formInstance.originaRules);

                                            //var customRules = JSON.clone(rules);

                                            if ( typeof(rules[c]) != 'undefined' && typeof(rules[c].conditions) != 'undefined' ) {
                                                _conditions = rules[c].conditions;
                                            } else if (typeof(rules['_case_'+_caseName]) != 'undefined' && typeof(rules['_case_'+_caseName].conditions) != 'undefined') {
                                                _conditions = rules['_case_'+_caseName].conditions;
                                            }
                                            if (_conditions.length > 1) { // more than one condition
                                                for (let _ci = 0, _ciLen = _conditions.length; _ci < _ciLen; _ci++) {
                                                    if (
                                                        Array.isArray(_conditions[_ci].case)
                                                        && _conditions[_ci].case.indexOf(fields[_caseName]) > -1
                                                        ||
                                                        _conditions[_ci].case == fields[_caseName]
                                                    ) {
                                                        // Inherited first
                                                        caseRules = merge(_conditions[_ci].rules, caseRules);
                                                        //caseRules = _conditions[_ci].rules;
                                                    }
                                                }
                                            } else {
                                                if (
                                                    Array.isArray(_conditions[0].case)
                                                    && _conditions[0].case.indexOf(fields[_caseName]) > -1
                                                    ||
                                                    _conditions[0].case == fields[_caseName]
                                                ) {
                                                    // Inherited first
                                                    caseRules = merge(_conditions[0].rules, caseRules);
                                                    //caseRules = _conditions[0].rules;
                                                } else {
                                                    var _filter = {};
                                                    _filter['case'] = fields[_caseName];
                                                    try {
                                                        caseRules = merge(new Collection(_conditions).findOne(_filter).rules, caseRules)
                                                        //caseRules = new Collection(_conditions).findOne(_filter).rules
                                                        //caseRules = new Collection(_conditions).findOne(_filter).rules;
                                                    } catch (err) {
                                                        console.warn('Trying to eval undeclared or misconfigured case `"_case_'+ _caseName +'"`: `'+ fields[_caseName] +'`.\Now Skipping it, please check your rules and fix it if needed.');
                                                        // else -> caseRules = {}
                                                    }

                                                    _filter = null;
                                                }
                                            }
                                            _conditions = null;



                                            // Setting up new validation rules
                                            for (let _f in caseRules) {
                                                // if ( typeof(customRules[_f]) == 'undefined' ) {
                                                    customRules[_f] = caseRules[_f];
                                                // } else {
                                                //     // do not override customRules
                                                //     customRules[_f] = merge(customRules[_f], caseRules[_f]);
                                                // }

                                            }
                                            // formInstance._current_caseName = _caseName;
                                            // if ( typeof(formInstance._current_case) == 'undefined' ) {
                                            //     formInstance._current_case = {};
                                            // }
                                            // formInstance._current_case[_caseName] = customRules;

                                            caseRules = null;
                                            // reset binding
                                            reBindForm($_form, customRules);
                                        }
                                    }
                                }


                                //console.debug('placing event on ', $fields[caseName].name, caseEvent)
                                // We need to bind the case event and the input event at the same time
                                // search for grouped els
                                // var grpName = $fields[caseName].name;
                                // var selectedEls = [], sl = 0;
                                // if ( $formOrElement.length > 1 ) {
                                //     for (let g = 0, gLen = $formOrElement.length; g < gLen; g++) {
                                //         if (
                                //             $formOrElement[g].name ==  grpName
                                //             && $formOrElement[g].type == $fields[caseName].type
                                //             && $formOrElement[g].id != $fields[caseName].id
                                //         ) {
                                //             selectedEls[sl] = $formOrElement[g];
                                //             ++sl;
                                //         }
                                //     }
                                // }
                                // This portion of code is used for case value change
                                // var $elementToBind = (selectedEls.length > 0) ? selectedEls : $fields[caseName];
                                //     addListener(gina, $elementToBind, 'change.', function(event) {
                                //         event.preventDefault();
                                //         console.debug('Now rebinding on ', event.currentTarget.name +' == '+ event.currentTarget.value );
                                //         redefineRulingContext(event.currentTarget, rules, c);
                                //     });

                                // handles _case_* change; also useful if your are using radio tabs as cases triggers
                                addListener(gina, $fields[caseName], [ caseEvent, 'change.'+$fields[caseName].id ], function(event) {
                                    event.preventDefault();
                                    console.debug('First rebinding on ', event.currentTarget.name +' == '+ event.currentTarget.value );
                                    redefineRulingContext(event.currentTarget, rules, c);
                                });

                            } // EO caseEvent
                            */
                            caseValue = allFields[caseName];
                            // #B129 — coerce the CASE value itself (the direct-case
                            // site's semantics: unconditional string "true"/"false"
                            // -> boolean, isGFFCtx gate kept). The old shape tested
                            // `fields[field]` — the OUTER field being validated — so
                            // a boolean `case` never coerced unless the outer field's
                            // own value happened to be "true"/"false", which instead
                            // CLOBBERED the case value for that field's pass. Masked
                            // in full-form passes by the direct-case site below;
                            // unmasked in single-element/live-check mode.
                            // was:
                            // if (isGFFCtx) {
                            //     if (fields[field] == "true")
                            //         caseValue = true;
                            //     else if (fields[field] == "false")
                            //         caseValue = false;
                            // }
                            if (isGFFCtx) {
                                if (caseValue == "true")
                                    caseValue = true;
                                else if (caseValue == "false")
                                    caseValue = false;
                            }


                            // filtering conditions
                            for (var _c = 0, _cLen = rules[c].conditions.length; _c < _cLen; ++_c) {

                                // #B918 — a `case` written `/pattern/flags` is tested against the
                                // driver's value. It was compared as a string, so it never matched
                                // and neither its requirements nor its excludes applied. A value or
                                // an Array of values is compared as before.
                                // was:
                                // if (
                                //     Array.isArray(rules[c].conditions[_c].case)
                                //         && rules[c].conditions[_c].case.indexOf(caseValue) == -1
                                //     ||
                                //     !Array.isArray(rules[c].conditions[_c].case)
                                //         && rules[c].conditions[_c].case != caseValue
                                // ) {
                                caseRegExp = getCaseRegExp(rules[c].conditions[_c].case);
                                if (
                                    Array.isArray(rules[c].conditions[_c].case)
                                        && rules[c].conditions[_c].case.indexOf(caseValue) == -1
                                    ||
                                    caseRegExp
                                        && !caseRegExp.test(caseValue)
                                    ||
                                    !Array.isArray(rules[c].conditions[_c].case)
                                        && !caseRegExp
                                        && rules[c].conditions[_c].case != caseValue
                                ) {
                                    continue;
                                }

                                // enter condition rules
                                for (var _r in rules[c].conditions[_c].rules) {
                                    if (/^_comment$/i.test(_r)) continue;
                                    // ignore if we are testing on caseField or if $field does not exist
                                    // (#B921: a RegExp key never passes this guard, no control bears its name; each
                                    // control it matches has its own literal key since expandCaseRegExpKeys, so the
                                    // RegExp branch below is not reached)
                                    if (_r == caseName || !$fields[_r]) continue;
                                    //if (_r == caseName || !$fields[caseName]) continue;
                                    // ok, not the current case but still,
                                    // we want to apply the validation when the field is not yet listed
                                    if (field != _r && !/^\//.test(_r) ) {
                                        if (
                                            typeof(fields[_r]) == 'undefined'
                                            &&  typeof(allFields[_r]) != 'undefined'
                                        ) {
                                            fields[_r] = allFields[_r];
                                            localRuleObj = ( typeof(rules[_r]) != 'undefined' ) ? rules[_r] : {};
                                            rules[_r] = merge(rules[c].conditions[_c].rules[_r], localRuleObj);

                                            checkFieldAgainstRules(_r, rules, fields);
                                            continue;
                                        }
                                    }


                                    if ( /^\//.test(_r) ) { // RegExp found
                                        re      = _r.match(/\/(.*)\//).pop();
                                        flags   = _r.replace('/'+ re +'/', '');
                                        // fix escaping "[" & "]"
                                        re      = re.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
                                        re      = new RegExp(re, flags);
                                        if ( re.test(field)  ) {
                                            // depending on the case value, replace/merge original rule with condition rule
                                            // if ( typeof(allFields[caseField]) == 'undefined' ) {
                                            //     allFields[caseField] =  $fields[c.replace(/^\_case\_/, '')].value
                                            // }
                                            // caseValue = allFields[caseField];
                                            // if (isGFFCtx) {
                                            //     if (fields[field] == "true")
                                            //         caseValue = true;
                                            //     else if (fields[field] == "false")
                                            //         caseValue = false;
                                            // }
                                            if (
                                                rules[c].conditions[_c].case == caseValue
                                                ||
                                                // test for regexp
                                                /^\//.test(rules[c].conditions[_c].case)
                                                && new RegExp(rules[c].conditions[_c].case).test(caseValue)
                                            ) {
                                                localRuleObj = ( typeof(rules[_r]) != 'undefined' ) ? rules[_r] : {};
                                                rules[_r] = merge(rules[c].conditions[_c].rules[_r], localRuleObj);
                                            }
                                            // check each field against rule only if rule exists 1/3
                                            if ( caseName != _r && typeof(rules[_r]) != 'undefined') {
                                                checkFieldAgainstRules(_r, rules, fields);
                                            }
                                        }
                                    } else {
                                        if ( typeof(rules[c].conditions[_c].rules[_r]) != 'undefined' ) {
                                            // depending on the case value, replace/merge original rule with condition rule
                                            //caseField = c.replace(/^\_case\_/, '');
                                            caseField = _r;
                                            // #B920 — this branch no longer writes `caseValue`. It stored
                                            // the named field's value there (a boolean when that field's
                                            // rule says isBoolean) and nothing here read it: the next reader
                                            // was the filter of the block's NEXT condition, which then
                                            // compared its `case` with this field's value instead of the
                                            // driver's, so a later condition whose case equalled it
                                            // applied. `caseValue` keeps the driver's value for every
                                            // condition of the block.
                                            // was:
                                            // caseValue = fields[caseField];

                                            if ( typeof($fields[caseField]) == 'undefined' ) {
                                                console.warn('ignoring case `'+ caseField +'`: field `'+ +'` not found in your DOM');
                                                continue;
                                            }
                                            // by default
                                            // if ( typeof(allFields[caseField]) == 'undefined' ) {
                                            //     allFields[caseField] =  $fields[caseField].value
                                            // }
                                            // caseValue =  allFields[caseField];
                                            // boolean caseValue
                                            // #B920 — was (the coercion of the value written above):
                                            // if (
                                            //     isGFFCtx
                                            //     && /^(true|false)$/i.test(caseValue)
                                            //     && typeof(rules[caseField]) != 'undefined'
                                            //     && typeof(rules[caseField].isBoolean) != 'undefined'
                                            //     && /^(true)$/i.test(rules[caseField].isBoolean)
                                            // ) {
                                            //     caseValue = ( /^(true)$/i.test(caseValue) ) ? true : false;
                                            // }

                                            if (
                                                //rules[c].conditions[_c].case == caseValue
                                                typeof(rules[c].conditions[_c].rules[_r]) != 'undefined'
                                                // ||
                                                // // test for regexp
                                                // /^\//.test(rules[c].conditions[_c].case)
                                                // && new RegExp(rules[c].conditions[_c].case).test(caseValue)
                                            ) {
                                                localRuleObj = ( typeof(rules[c].conditions[_c].rules[_r]) != 'undefined' ) ? rules[c].conditions[_c].rules[_r] : {};
                                                //rules[_r] = merge(rules[c].conditions[_c].rules[_r], localRuleObj);
                                                rules[_r] = localRuleObj;
                                            }

                                            // #B914 — a radio or checkbox group this matching condition
                                            // requires, which the pass never collected: the collector leaves
                                            // an unchecked group out unless the field's OWN rule says
                                            // isRequired (#B221), so a group required only through the case
                                            // reached the check below with no value and was never refused on
                                            // the pass. It was refused from the second pass on, once the case
                                            // rule had been written into the stored rules (the #B885
                                            // persistence) and the collector read it there; a `$`-bearing
                                            // rule set, which always worked on a copy, never refused it. Enter
                                            // it as '', the value #B221 collects, so isRequired adjudicates it
                                            // here, once per pass: a group the engine already holds (`d[_r]`:
                                            // collected, or entered by an earlier field's scan) is left alone.
                                            // A staged file input is also uncollected and is left out: its
                                            // data travels in its hidden fields. A condition that does not
                                            // match, or does not require the group, enters nothing, so the
                                            // posted data is unchanged. The guard above already skips the
                                            // driver and a name with no control in `$fields`.
                                            if (
                                                typeof(fields[_r]) == 'undefined'
                                                && typeof(d[_r]) == 'undefined'
                                                && /^(radio|checkbox)$/i.test($fields[_r].type)
                                                && localRuleObj
                                                && /^true$/i.test(localRuleObj.isRequired)
                                            ) {
                                                fields[_r] = '';
                                                d.addField(_r, fields[_r]);
                                            }

                                            // #B1095 — a staged file input this matching condition names, which the pass
                                            // never collected (the collectors give a staged input the names of its files
                                            // only under a rule of its own, #B1058): enter those names, as they do, so the
                                            // condition's rule judges the files it holds, once per pass (`d[_r]` marks it
                                            // entered). Its value never reaches the data: the terminal block leaves every
                                            // staged control out (#B1099). The guard's first line holds both reads, so
                                            // #B914's `d[_r]` line above stays the only one of its kind.
                                            if (
                                                typeof(fields[_r]) == 'undefined' && typeof(d[_r]) == 'undefined'
                                                && isStagedUploadControl($fields[_r])
                                                && localRuleObj
                                            ) {
                                                fields[_r] = stagedUploadValueOf($fields[_r]);
                                                d.addField(_r, fields[_r]);
                                            }

                                            // check each field against rule only if rule exists 2/3
                                            //if ( caseName != _r && typeof(rules[_r]) != 'undefined' ) {
                                            if ( caseName != _r && typeof(rules[_r]) != 'undefined' && typeof(fields[_r]) != 'undefined' ) {
                                                checkFieldAgainstRules(_r, rules, fields);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (isInCase) continue;

                    // #B229 — a field that DRIVES a `_case_` still owns its BASE
                    // rules. `caseName` is assigned inside the `_case_` scan loop
                    // above, which runs in full on EVERY field iteration, so at this
                    // point it always holds the LAST scanned `_case_` key's driver
                    // name. The old combined tail therefore skipped the whole rest of
                    // the iteration for that driver — base-rule check included — so a
                    // rule shape { "group": { "isRequired": true }, "_case_group": {…} }
                    // never adjudicated `group` on the bind pass, the live-check
                    // global pass OR the submit pass: the form never gated and an
                    // empty submit went out unvalidated (the #B221 silent-submit
                    // class, resurfacing for the self-driving shape — downstream of
                    // #B221's collection fix, which already admits the group as '').
                    // The driver's `allFields` entry is restored around the call:
                    // checkFieldAgainstRules ends every applied rule with
                    // `delete fields[field]` on the object it is handed, and
                    // `allFields[caseName]` is the case VALUE the scan block re-reads
                    // on every later field iteration — a deleted entry re-seeds from
                    // `$allFields[name].value`, which for a radio group is the FIRST
                    // member's value regardless of `.checked` (#B230, pre-existing).
                    // The direct-case block below stays skipped for the driver, so
                    // WHICH conditions apply is unchanged (measured: that block is
                    // never entered for a self-driving case, pre-fix or post-fix).
                    // was:
                    // if (isInCase || caseName == field) continue;
                    if ( caseName == field ) {
                        if ( typeof(rules[field]) != 'undefined' ) {
                            caseValueBackup = allFields[field];
                            checkFieldAgainstRules(field, rules, allFields);
                            if (
                                typeof(allFields[field]) == 'undefined'
                                && typeof(caseValueBackup) != 'undefined'
                            ) {
                                allFields[field] = caseValueBackup;
                            }
                        }
                        continue;
                    }

                    // #B230 — a `_case_` driver's entry in `allFields` IS the case
                    // VALUE every later reader consumes: the scan block above
                    // re-reads it on every subsequent field iteration (a missing
                    // entry re-seeds from `$allFields[name].value` — a radio
                    // group's FIRST member regardless of `.checked`), and the
                    // direct-case block below reads it in THIS iteration. Site
                    // 3/3's adjudication deletes it (checkFieldAgainstRules ends
                    // every applied rule with `delete fields[field]` on the
                    // object it is handed), so a non-last driver's conditions
                    // matched a value the user never picked on later scans and
                    // matched nothing (`undefined`) in its own direct-case pass.
                    // Back the entry up and restore it after the check — gated
                    // on the field driving a `_case_` in the live `rules` OR in
                    // the pass-entry clone `allRules`: inside a direct-case
                    // recursion `rules` is the condition's own rule set (no
                    // `_case_` keys), so `hasCase` alone is blind there
                    // (measured — the union is load-bearing). Non-driver fields
                    // keep the delete untouched: the pull-in gate, the
                    // direct-case exclude injection and the async-`query`
                    // re-validation input all read those absences today.
                    baseValueBackup = allFields[field];
                    // check each field against rule only if rule exists 3/3
                    if ( typeof(rules[field]) != 'undefined' ) {
                        //checkFieldAgainstRules(field, rules, fields);
                        checkFieldAgainstRules(field, rules, allFields);
                    }
                    // #B230 restore — see the block comment above
                    if (
                        ( hasCase || typeof(allRules['_case_' + field]) != 'undefined' )
                        && typeof(baseValueBackup) != 'undefined'
                        && typeof(allFields[field]) == 'undefined'
                    ) {
                        allFields[field] = baseValueBackup;
                    }

                    if (hasCase) {
                        ++i; // add sub level
                        conditions = rules['_case_' + field]['conditions'];

                        if ( !conditions ) {
                            throw new Error('[ ginaFormValidator ] case `_case_'+field+'` found without `condition(s)` !\nPlease, check your delcaration for `_case_'+ field +'`');
                        }


                        for (let c = 0, cLen = conditions.length; c<cLen; ++c) {
                            // by default
                            //caseValue = fields[field];
                            caseValue =  allFields[field];

                            if (isGFFCtx) {
                                if (fields[field] == "true")
                                    caseValue = true;
                                else if (fields[field] == "false")
                                    caseValue = false;
                            }

                            //console.debug(caseValue +' VS '+ conditions[c]['case'], "->", (caseValue == conditions[c]['case'] || Array.isArray(conditions[c]['case']) && conditions[c]['case'].indexOf(caseValue) > -1) );
                            if (
                                conditions[c]['case'] === caseValue
                                ||
                                Array.isArray(conditions[c]['case'])
                                    && conditions[c]['case'].indexOf(caseValue) > -1
                                ||
                                /^\//.test(conditions[c]['case'])
                            ) {

                                //console.debug('[fields ] ' + JSON.stringify(fields, null, 4));
                                localRules = {};
                                // exclude case field if not declared in rules && not disabled
                                if (
                                    typeof(conditions[c]['rules'][field]) == 'undefined'
                                    && typeof(allFields[field]) == 'undefined'
                                    ||
                                    $fields[field].disabled
                                ) {
                                    conditions[c]['rules'][field] = { exclude: true }
                                }
                                for (var f in conditions[c]['rules']) {
                                    if (/^_comment$/i.test(f)) continue;
                                    // #B921 — a name expandCaseRegExpKeys added for a RegExp key of this
                                    // condition: the RegExp branch below covers it, as it did before
                                    if (
                                        caseRegExpKeyNames
                                        && caseRegExpKeyNames['_case_' + field + '|' + c]
                                        && caseRegExpKeyNames['_case_' + field + '|' + c][f]
                                    ) continue;
                                    //console.debug('F: ', f, '\nrule: '+ JSON.stringify(conditions[c]['rules'][f], null, 2));
                                    if ( /^\//.test(f) ) { // RegExp found

                                        re      = f.match(/\/(.*)\//).pop();
                                        flags   = f.replace('/'+ re +'/', '');
                                        // fix escaping "[" & "]"
                                        re      = re.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
                                        re      = new RegExp(re, flags);

                                        for (var localField in $fields) {
                                            if ( re.test(localField) ) {
                                                if ( /^\//.test(conditions[c]['case']) ) {
                                                    re      = conditions[c]['case'].match(/\/(.*)\//).pop();
                                                    flags   = conditions[c]['case'].replace('/'+ re +'/', '');
                                                    re      = new RegExp(re, flags);

                                                    if ( re.test(caseValue) ) {
                                                        localRules[localField] = conditions[c]['rules'][f];
                                                    }

                                                } else {
                                                    localRules[localField] = conditions[c]['rules'][f]
                                                }

                                                // we need to add it to fields list if not declared
                                                if (
                                                    typeof(fields[localField]) == 'undefined'
                                                    && typeof($fields[localField]) != 'undefined'
                                                    && typeof($fields[localField].value) != 'undefined'
                                                ) {
                                                    // #B1095 — a staged file input is judged on the files it holds, as below
                                                    fields[localField] = ( isStagedUploadControl($fields[localField]) ) ? stagedUploadValueOf($fields[localField]) : $fields[localField].value;//caseValue is not goo here
                                                    if (isGFFCtx && /(true|false)/i.test(fields[localField] ) ) {
                                                        if (fields[localField] == "true")
                                                            fields[localField]  = true;
                                                        else if (fields[localField] == "false")
                                                            fields[localField]  = false;
                                                    }
                                                    d.addField(localField, fields[localField]);
                                                    if ( typeof(allRules[localField]) != 'undefined' ) {
                                                        localRules[localField] = merge(localRules[localField], allRules[localField])
                                                    }
                                                }
                                            }
                                        }

                                    } else {
                                        if ( /^\//.test(conditions[c]['case']) ) {

                                            re      = conditions[c]['case'].match(/\/(.*)\//).pop();
                                            flags   = conditions[c]['case'].replace('/'+ re +'/', '');
                                            // fix escaping "[" & "]"
                                            re      = re.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
                                            re      = new RegExp(re, flags);

                                            if ( re.test(caseValue) ) {
                                                localRules[f] = conditions[c]['rules'][f]
                                            }

                                        } else {
                                            localRules[f] = conditions[c]['rules'][f]
                                        }

                                        // we need to add it to fields list if not declared
                                        // if ( typeof(fields[f]) == 'undefined' ) {
                                        //     fields[f] = caseValue;
                                        // }
                                        if (
                                            typeof(fields[f]) == 'undefined'
                                            && typeof($fields[f]) != 'undefined'
                                            && typeof($fields[f].value) != 'undefined'
                                        ) {
                                            // #B1095 — a staged file input is judged on the files it holds, as the collectors
                                            // judge it, never on its own value ('' for an edit form's saved file, the
                                            // browser's placeholder after a staging)
                                            fields[f] = ( isStagedUploadControl($fields[f]) ) ? stagedUploadValueOf($fields[f]) : $fields[f].value;
                                            if (isGFFCtx && /(true|false)/i.test(fields[f] ) ) {
                                                if (fields[f] == "true")
                                                    fields[f]  = true;
                                                else if (fields[f] == "false")
                                                    fields[f]  = false;
                                            }

                                            d.addField(f, fields[f]);
                                            if ( typeof(allRules[f]) != 'undefined' ) {
                                                localRules[f] = merge(localRules[f], allRules[f])
                                            }
                                        }
                                    }
                                }



                                ++subLevelRules; // add sub level
                                if (isGFFCtx)
                                    forEachField($formOrElement, allFields, allRules, fields, $fields, localRules, cb, i);
                                else
                                    return forEachField($formOrElement, allFields, allRules, fields, $fields, localRules, cb, i);
                            }

                        }
                        --i;
                    }
                } // EO for
            }

            --subLevelRules;

            if (i <= 0 && subLevelRules < 0) {

                // #B1058 — a staged file input is judged on the files it holds (getStagedUploadValue) and
                // never sent: its value leaves the data here, once every rule of the pass has run, since
                // `isRequired(false)` takes a name back out of the exclusions. A pass without controls
                // (the server's) has nothing to leave out. Written inline: this block is run on its own
                // by the tests that lift forEachField, with only the names it already used.
                // #B1099 — the loop walks the controls, not the collected values: the scan loop's check of
                // a field that a matching `_case_` condition names deletes it from `fields` once its rules
                // are applied (checkFieldAgainstRules), so a staged input with a top-level rule that such a
                // condition also named had left `fields` by now, and its value (its files' names, or '')
                // was posted beside its hidden fields. Every staged control that has an engine field is
                // left out, whichever site of the pass judged it.
                // was: for (var stagedName in fields) {
                if ( $fields ) {
                    for (var stagedName in $fields) {
                        if (
                            $fields[stagedName]
                            && $fields[stagedName].type == 'file'
                            && typeof($fields[stagedName].getAttribute) == 'function'
                            && $fields[stagedName].getAttribute('data-gina-form-upload-action')
                            && d[stagedName]
                            && typeof(d[stagedName].exclude) == 'function'
                        ) {
                            d[stagedName].exclude(true);
                        }
                    }
                }
                var errors = d['getErrors']();
                // adding data attribute to handle display refresh
                for (var field in errors) {
                    // #B880 — declared: the undeclared loop variable wrote a GLOBAL `rule` (sloppy
                    // mode) on the first validation that found an error, which reBindForm then read
                    // (#B802). Block-scoped, it shadows nothing else in forEachField.
                    // was: for (rule in errors[field])
                    for (let rule in errors[field]) {
                        if (!fieldErrorsAttributes[field]) {
                            fieldErrorsAttributes[field] = ''
                        }

                        if (fieldErrorsAttributes[field].indexOf(rule) < 0)
                            fieldErrorsAttributes[field] += rule +' ';
                    }

                    if (isGFFCtx)
                        $fields[field].setAttribute('data-gina-form-errors', fieldErrorsAttributes[field].substring(0, fieldErrorsAttributes[field].length-1))
                }

                //calling back
                try {
                    data = formatData( d['toData']() );

                    if ( envIsDev && isGFFCtx && typeof(window.ginaToolbar) != 'undefined' && window.ginaToolbar ) {
                        // update toolbar
                        if (!gina.forms.validated)
                            gina.forms.validated = {};

                        if (!gina.forms.validated[id])
                            gina.forms.validated[id] = {};

                        var objCallback = {
                            id          : id,
                            validated   : data
                        };

                        window.ginaToolbar.update('forms', objCallback);
                    }
                } catch (err) {
                    throw err
                }
                hasParsedAllRules = true;
                if (!hasBeenValidated && asyncCount <= 0) {
                    if ( typeof(cb) != 'undefined' && typeof(cb) === 'function' ) {
                        cb._errors = d['getErrors']();
                        cb._data = d['toData']();
                        triggerEvent(gina, $formOrElement, 'validated.' + id, cb);
                    } else {
                        hasBeenValidated = true;
                        return {
                            'isValid'   : d['isValid'],
                            'error'     : errors,
                            'data'      : data
                        }
                    }
                }
            }
        }


        // #B334 — three defects lived in this one registration:
        //   (a) it registered for EVERY pass, but a cb-less pass never dispatches
        //       `validated.<id>` (the terminal block returns the result object
        //       instead) — its listener was pure accumulation;
        //   (b) `event.detail` IS the DISPATCHING pass's callback, and the body ran
        //       it unconditionally — so every stale listener replayed the dispatcher's
        //       callback once (measured: two listeners -> one dispatch -> two
        //       `validate.<id>` dispatches -> two send() calls for one click);
        //   (c) the `removeListener` call in the body carries no fn ref, and
        //       events.js then only deletes the registry key —
        //       `removeEventListener(name, undefined)` detaches nothing, so every
        //       pass's listener stayed on the node for the page's lifetime.
        // The listener now registers only when a callback exists, consumes ONLY its
        // own pass's dispatch (detail identity), and detaches itself on consumption
        // (a mid-dispatch removal also stops a not-yet-run duplicate per DOM spec).
        // was: if (isGFFCtx) {
        //          addListener(gina, $formOrElement, evt, function(event) {
        if ( isGFFCtx && typeof(cb) === 'function' ) {
            addListener(gina, $formOrElement, evt, function onValidatedOwnPass(event) {
                event.preventDefault();

                if ( event.detail !== cb ) {
                    // another pass's completion — not ours to consume
                    return;
                }
                event.currentTarget.removeEventListener(event.type, onValidatedOwnPass, false);

                if (!hasBeenValidated) {
                    hasBeenValidated    = true;
                    hasParsedAllRules   = false;
                    asyncCount          = 0;

                    var _cb         = event.detail;
                    var _data       = _cb._data || d['toData']();
                    var cbErrors    = _cb._errors || d['getErrors']() || null;

                    console.debug('instance errors: ', instance.$forms[id].errors, ' VS cbErrors: ', cbErrors, d['isValid'](), ' VS d.getErrors(): ',d['getErrors']() );

                    if ( cbErrors.count() > 0 && d['isValid']()) {
                        d['isValid'] = function() {
                            return false;
                        }
                    }

                    _cb({
                        'isValid'   : d['isValid'],
                        'error'     : cbErrors,
                        'data'      : formatData( _data )
                    });
                    removeListener(gina, event.target, 'validated.' + event.target.id);


                    return
                }
            });
        }

        // 0 is the starting level
        if (isGFFCtx)
            forEachField($formOrElement, allFields, allRules, fields, $fields, rules, cb, 0);
        else
            return forEachField($formOrElement, allFields, allRules, fields, $fields, rules, cb, 0);
    }

    /**
     * setErrorLabels — register per-culture overrides for gina's built-in rule
     * error labels (browser only). Global to the validator: all bound forms share
     * the built-in label catalog. Call once, typically keyed off gina.config.culture
     * (whispered from the request's negotiated culture):
     *   gina.validator.setErrorLabels({ isRequired: '...' });          // current culture
     *   gina.validator.setErrorLabels({ isRequired: '...' }, 'fr_FR'); // explicit culture
     * English defaults fill any rule the app does not translate; a per-field/rule
     * `error` string still wins. Custom user-defined rules already carry app messages
     * and are untouched.
     *
     * @param   {object} labels      - { ruleName: message } for one culture.
     * @param   {string} [culture]   - Target culture; defaults to gina.config.culture.
     * @returns {object} the validator instance (chainable).
     * */
    var setErrorLabels = function (labels, culture) {
        if ( !labels || typeof(labels) != 'object' ) {
            return instance;
        }
        if ( !culture ) {
            culture = ( typeof(gina) != 'undefined' && gina.config && gina.config.culture )
                ? gina.config.culture
                : 'en';
        }
        if ( !instance._errorLabelsByCulture ) {
            instance._errorLabelsByCulture = {};
        }
        instance._errorLabelsByCulture[culture] = merge(
            JSON.clone(labels),
            instance._errorLabelsByCulture[culture] || {}
        );
        return instance;
    };

    var setupInstanceProto = function() {

        instance.target                 = document;
        instance.setOptions             = setOptions;
        instance.getFormById            = getFormById;
        instance.validateFormById       = validateFormById;
        instance.bindRegion             = bindFormsInRegion;
        instance.resetErrorsDisplay     = resetErrorsDisplay;
        instance.resetFields            = resetFields;
        instance.handleErrorsDisplay    = handleErrorsDisplay;
        instance.send                   = send;
        instance.setErrorLabels         = setErrorLabels;
        // #B341 - the engine consults the plugin's single definition of a withheld
        // autofill (#B478) to pick the honest `isRequired` label at submit time.
        instance.isAutofillValueWithheld = isAutofillValueWithheld;
        //instance.handleXhrResponse      = handleXhrResponse;
    }

    if (isGFFCtx) {
        return init(rules)
    } else {
        return backendInit(rules, data, formId, culture)
    }

};

if ( ( typeof(module) !== 'undefined' ) && module.exports ) {
    // Publish as node.js module
    module.exports  = ValidatorPlugin
} else if ( typeof(define) === 'function' && define.amd) {
    // Publish as AMD module
    define('gina/validator', ['utils/events', 'utils/dom', 'utils/effects', 'utils/data', 'lib/form-validator', 'lib/routing', 'lib/loading-state'], function(){ return ValidatorPlugin })
}