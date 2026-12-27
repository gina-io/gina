"use strict";
/**
 * onGinaLoaded
 *
 * Used in the framework to load gina from the Super controller
 *
 * NB.:
 *  - This file is built appart
 *  - On change, you have to restart the bundle !!
 *
 * Must be placed before gina <script> tag
 *
 * Instructions for closure compiler: https://github.com/google/closure-compiler/wiki/@suppress-annotations
 * */

window['originalContext']   = null;

// Public webroot exposed synchronously so `core.js::getDependencies` can
// compose the routing.json fetch URL before `onGinaLoaded` populates
// `gina.config.webroot`. Whispered server-side from `page.environment.webroot`
// (composed in controller.js with any X-Forwarded-Prefix the reverse proxy
// advertised).
/**@js_externs __ginaWebroot*/
window['__ginaWebroot']     = '{{ page.environment.webroot }}';

/**
 * onGinaLoaded
 * By modifying this portion of code, yo have to restart the bundle to apply changes
 * @param {object} gina
 *
 * @returns
 */
window['onGinaLoaded']      = function(gina) {

    if (!gina) {
        //console.debug('gina not ready yet');
        return false
    }

    if ( gina["isFrameworkLoaded"] ) {
        return true
    }

    var options = {
        /**@js_externs bundle*/
        'bundle': '{{ page.environment.bundle }}',
        /**@js_externs env*/
        'env'     : '{{ page.environment.env }}',
        /**@js_externs envIsDev*/
        'envIsDev' : ( /^true$/.test('{{ page.environment.envIsDev }}') ) ? true : false,
        /**@js_externs scope*/
        'scope'     : '{{ page.environment.scope }}',
        /**@js_externs scopeIsLocal*/
        'scopeIsLocal' : ( /^true$/.test('{{ page.environment.scopeIsLocal }}') ) ? true : false,
        /**@js_externs scopeIsProduction*/
        'scopeIsProduction' : ( /^true$/.test('{{ page.environment.scopeIsProduction }}') ) ? true : false,
        /**@js_externs isProxyHost*/
        'isProxyHost' : ( /^true$/.test('{{ page.environment.isProxyHost }}') ) ? true : false,
        /**@js_externs hostname*/
        'hostname': '{{ page.environment.hostname }}',
        /**@js_externs routing*/
        'routing': JSON.parse(decodeURIComponent('{{ page.environment.routing }}')),
        /**@js_externs reverseRouting*/
        'reverseRouting': JSON.parse(decodeURIComponent('{{ page.environment.reverseRouting }}')),
        /**@js_externs forms*/
        //'forms': JSON.parse(decodeURIComponent('{{ page.environment.forms }}')),
        /**@js_externs version*/
        version : '{{ page.environment.version }}',
        /**@js_externs webroot*/
        'webroot' : '{{ page.environment.webroot }}',
        /**@js_externs protocol*/
        'protocol' : '{{ page.environment.protocol }}',
        /**@js_externs culture*/
        'culture' : '{{ page.environment.culture }}',
        // #i18n — server-whispered built-in validator rule labels for the negotiated
        // culture (`_validator.<rule>` subset). Read into `gina.config.validatorLabels`
        // for the client validator overlay. Guarded parse so an empty/absent whisper
        // degrades to `{}` (controller emits `{}` when i18n is inactive).
        /**@js_externs validatorLabels*/
        'validatorLabels': (function () { try { return JSON.parse(decodeURIComponent('{{ page.environment.validatorLabels }}')); } catch (e) { return {}; } })()
    };

    if (
        typeof(gina['config']['routing']) != 'undefined'
        && gina['config']['routing'].count() > 0
        && typeof(gina['config']['reverseRouting']) != 'undefined'
        && !gina['config']['reverseRouting'].count()
        ||
        typeof(gina['config']['routing']) != 'undefined'
        && gina['config']['routing'].count() > 0
        && typeof(gina['config']['reverseRouting']) == 'undefined'
    ) {
        // console.debug('[REQUIRED] reverseRouting');
        var routing = gina['config']['routing'];
        var reverseRouting = {};
        for (let rule in routing) {
            // Route filtering is done on server side (server.js)
            if ( /\,/.test(routing[rule].url) ) {
                let urls = routing[rule].url.split(/\,/g);
                let r = 0;
                let rLen = urls.length;
                for (; r < rLen; ++r) {
                    reverseRouting[ urls[r] ] = rule
                }
            } else {
                reverseRouting[ routing[rule].url ] = rule
            }
        }// EO for (let rule in routing)

        gina['config']['reverseRouting'] = reverseRouting;
    }


    // Overriding in case of already defined config
    if ( typeof(gina['config']) != 'undefined' ) {
        for (let prop in gina['config'] ) {
           options[prop] = gina['config'][prop];
        }
    }
    gina['config'] = options;


    if ( /^true$/i.test(options.isProxyHost) ) {
        /**@js_externs proxyHost*/
        options['proxyHost'] = gina['config']['proxyHost'] = '{{ page.environment.proxyHost }}';
        /**@js_externs proxyHostname*/
        options['proxyHostname'] = gina['config']['proxyHostname'] =  '{{ page.environment.proxyHostname }}';
    }

    // #B1297 — what `gina.session.timeout` counts from: the milliseconds the session had left when
    // the server rendered the page (the server's clock at both ends), and the moment this script
    // ran, on the visitor's clock and on the page's monotonic clock. The visitor's clock is only
    // compared with itself, so a clock that is wrong changes nothing (one set forward while
    // the page is open shortens the count). NaN on a page without a
    // session block (the placeholder is then filled with nothing).
    // The same lines in utils/loader.js and in core.js: keep the two copies identical.
    var sessionLeftAtLoad   = parseInt('{{ page.data.session.remaining }}', 10);
    var sessionLoadedAt     = new Date().getTime();
    var sessionLoadedTick   = ( window['performance'] && typeof(window['performance']['now']) == 'function' )
                                ? window['performance']['now']()
                                : null;

    /**
     * getTimeout
     * The milliseconds left before the session ends: what it had left when the server rendered
     * the page, less the time elapsed since this script ran. Sets `expiresAt` (the visitor's clock).
     *
     * @param {object} _this - `gina.session`
     *
     * @returns {?number} 0 once ended, at most 2147483647 (the longest delay a timer takes);
     *   `null` when the page carries no session block
    */
    var getTimeout = function(_this) {
        // was: if (!_this['lastModified']) { return null; }
        if ( _this['lastModified'] && typeof(_this['lastModified']) == 'string' ) {
            _this['lastModified'] = new Date(_this['lastModified']);
        }
        if ( _this['createdAt'] && typeof(_this['createdAt']) == 'string' ) {
            _this['createdAt'] = new Date(_this['createdAt']);
        }
        if ( _this['originalTimeout'] && typeof(_this['originalTimeout']) == 'string' ) {
            _this['originalTimeout'] = parseInt(_this['originalTimeout']);
        }
        // was: _this['expiresAt'] = new Date(new Date(_this['lastModified']).getTime() + _this['originalTimeout'])
        // was: return _this['expiresAt'] - new Date();
        if ( isNaN(sessionLeftAtLoad) ) {
            return null;
        }
        var now     = new Date().getTime();
        var elapsed = now - sessionLoadedAt;
        if ( sessionLoadedTick !== null ) {
            var ticked = window['performance']['now']() - sessionLoadedTick;
            if ( ticked > elapsed ) {
                elapsed = ticked;
            }
        }
        if ( elapsed < 0 ) {
            elapsed = 0;
        }
        var left = Math.ceil(sessionLeftAtLoad - elapsed);
        _this['expiresAt'] = new Date(now + left);
        if ( left <= 0 ) {
            return 0;
        }
        return ( left > 2147483647 ) ? 2147483647 : left;
    }

    gina['session'] = {
        /**@js_externs id*/
        'id'                    : '{{ page.data.session.id }}' || null,
        /**@js_externs originalTimeout*/
        'originalTimeout'       : '{{ page.data.session.timeout }}' || (1000 * 60 * 5),
        /**@js_externs createdAt*/
        'createdAt'             : '{{ page.data.session.createdAt }}' || null,
        /**@js_externs lastModified*/
        'lastModified'          : '{{ page.data.session.lastModified }}' || null,
        /**@js_externs expiresAt*/
        'expiresAt'             : null
    };

    gina['session'].__defineGetter__("timeout", function () {
        return getTimeout(this);
    });
    // trigger timeout assignment - will trigger a compilation warning
    gina['session'].timeout;



    /**
     * getRouting
     *
     * @param {string} [bundle|rule] - Where rule is <route@bundle>
     *
     * @returns {Object} routing
    */
    gina['config']['getRouting'] = function(bundle) {

        var routes      = {};
        var routing     = gina['config']['routing'];

        if ( typeof(bundle) == 'undefined' ) {
            return routing;
        }

        // // In case we need route from another bundle
        // // This should only get exposed routes
        // if ( bundle != gina['config']['bundle'] ) {
        //     // _gina/routes/get/<rule>

        //     // Add to current routing
        // }


        var re = new RegExp("\\@" + bundle + String.fromCharCode(36)); // Closure compiler requirements: $ -> String.fromCharCode(36)

        // var route       = null;
        for (var route in routing) {
            if ( re.test(route) )
                routes[route] = routing[route]
        }
        re = null;

        return (routes['count']() > 0) ? routes : null
    };

    // Globals
    window['GINA_ENV']              = '{{ page.environment.env }}';
    window['GINA_ENV_IS_DEV']       = /^true$/i.test('{{ page.environment.envIsDev }}') ? true: false;
    if (
        typeof(location.search) != 'undefined' && /debug\=/i.test(location.search)
        ||
        !location.search && /\?/.test(location.href)
    ) {
        // Deep copy
        var search = (' ' + location.search).slice(1);
        if (!search && /\?/.test(location.href) ) {
            search = location.href.match(/\?.*/);
            if (Array.isArray(search) && search.length > 0) {
                search = search[0]
            }
        }
        var matched = search.match(/debug=(true|false)/);
        if (matched) {
            window['GINA_ENV_IS_DEV'] = gina['config']['envIsDev'] = ( /^true$/i.test(matched[0].split(/\=/)[1]) ) ? true: false;
        }
        matched = null;
        search  = null;
    }

    gina["isFrameworkLoaded"]       = true;
    gina["setOptions"](options);

    try {
        gina["forms"]               = JSON.parse(decodeURIComponent('{{ page.environment.forms }}'));
    } catch (err) {
        throw err
    }


    // Adding css to the head
    var link        = null
        , cssPath   = "css/vendor/gina/gina.min.css"
    ;

    // check if css has not been added yet
    var links       = document.head.getElementsByTagName('link')
        , i         = 0
        , len       = links.length
        , found     = false
        , re        = new RegExp(cssPath)
    ;

    for (; i < len; ++i ) {
        if ( re.test(links[i].href) ) {
            found = true;
            break
        }
    }
    links   = null;
    i       = null;
    len     = null;
    re      = null;

    if (!found) { // add css
        link            = document.createElement('link');
        link.href       = options['webroot'] + cssPath;
        link.media      = "screen";
        link.rel        = "stylesheet";
        link.type       = "text/css";

        // document.getElementsByTagName('head')[0].appendChild(link);
        var headEls = document.getElementsByTagName('head')[0];
        var existingLinks = headEls.getElementsByTagName('link');
        if (
            existingLinks
            && typeof(existingLinks.length) != 'undefined'
            && existingLinks.length > 0
        ) {
            // Must be the first link
            // console.debug("placed before");
            headEls.insertBefore(link, existingLinks[0]);
        } else {
            // console.debug("placed after");
            headEls.appendChild(link);
        }
        existingLinks = null;
        headEls = null;
    }

    // removed: toolbar is no longer bundled into gina.min.js
    // In dev mode, statusbar.html provides ginaToolbar via Object.defineProperty shim

    return true;
}