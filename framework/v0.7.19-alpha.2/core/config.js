//"use strict";
/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */
//Imports.
var fs              = require('fs');
var path            = require('path');
var os              = require('os');
var dns             = require('dns');
var util            = require('util');
var Events          = require('events');
var EventEmitter    = require('events').EventEmitter;
var locales         = require('./locales');
var lib             = require('./../lib');
// #B360 — the unanchored-`requirements` boot warning (server-side only; reads routing, never rewrites it)
var requirementsAnchor = require('./config.requirements-anchor');
// #B1124 — the boot warning for a route `param` binding under a key gina reads as configuration, and
// #B1143's for a URL placeholder followed by a character other than a letter, a digit or an underscore (both read routing only)
var paramBindings   = require('./config.param-bindings');
var Domain          = lib.Domain;
var domainLib       = new Domain();
var merge           = lib.merge;
var inherits        = lib.inherits;
var console         = lib.logger;
var Collection      = lib.Collection;
var modelUtil       = new lib.Model();
var secrets         = lib.secrets;
var i18n            = lib.i18n;
var sessionLifetime = lib.sessionLifetime;

/**
 * The framework's env template (`core/template/conf/env.json`), parsed once
 * per process and shared by every `Config` instance.
 *
 * #B610 — `new Config()` runs on every request (three times: `hasViews` and
 * `loadBundleConfiguration` in core/server.js, `resolveRouteConfig` in
 * core/router.js) and the constructor used to evaluate
 * `requireJSON(<framework>/core/template/conf/env.json)` for BOTH `this.Env`
 * and `this.Scope` on each construction. `requireJSON` has no cache, so that
 * was six synchronous disk reads + parses per request in every bundle — 27%
 * of a trivial JSON route's CPU. The template is read-only (every use is a
 * field read: `defEnv`, `defScope`, `defExt`, `registeredEnvs`, the
 * `${bundle}`/`${env}` lookups in `loadWithTemplate`), so one shared object
 * is safe; `test/core/config-env-template-memo.test.js` pins that on a real
 * boot. Lazy on purpose: `GINA_FRAMEWORK_DIR` is resolved by the first
 * construction, exactly when it used to be — never at module load.
 *
 * @type {(object|null)}
 * @private
 */
var _frameworkEnvTemplate = null;

/**
 * Returns the parsed framework env template, reading it on the first call only.
 *
 * @inner
 * @private
 * @returns {object} the parsed `core/template/conf/env.json`
 *
 * @example
 * var tpl = getFrameworkEnvTemplate();
 * tpl.defEnv;   // → 'dev'
 * getFrameworkEnvTemplate() === tpl;   // → true (no second read)
 */
function getFrameworkEnvTemplate() {
    if ( _frameworkEnvTemplate === null ) {
        _frameworkEnvTemplate = requireJSON( getEnvVar('GINA_FRAMEWORK_DIR') +'/core/template/conf/env.json');
    }
    return _frameworkEnvTemplate;
}


/**
 * @module gina/core/config
 */
/**
 * Loads, merges, and exposes the full project configuration for all registered
 * bundles, environments, and scopes. Acts as a singleton after first
 * initialisation (`Config.initialized`). Raises `'config#complete'` when all
 * bundle configs have been resolved.
 *
 * TODO - split Config.Env & Config.Host
 *
 * @class Config
 * @constructor
 * @param {object} opt - Configuration options
 * @param {string} opt.env - Active environment name (e.g. `'development'`)
 * @param {string} opt.scope - Active scope (e.g. `'local'`)
 * @param {string} opt.projectName - Name of the project being loaded
 * @param {string} opt.startingApp - Bundle name being started
 * @param {string} opt.ginaPath - Absolute path to the gina framework install
 * @param {string} opt.executionPath - Project root path
 * @param {boolean} [contextResetNeeded] - When `true`, resets the global context before init
 */
function Config(opt, contextResetNeeded) {

    var self = this;
    if (
        !Config.initialized
        && typeof(contextResetNeeded) != 'undefined'
        && /^true$/i.test(contextResetNeeded)
    ) {
        // requirements
        setContext('env', opt.env);
        setContext('scope', opt.scope);
        setContext('projectName', opt.projectName || getContext('projectName'));
        setContext('bundle', opt.startingApp);
        // reset context
        resetContext();
    }

    // framework settings from homedir
    var homedir = getEnvVar('GINA_HOMEDIR');
    var framework = {
        ports : _( homedir +'/ports.json', true),
        portsReverse : _( homedir +'/ports.reverse.json', true),
        project : _( homedir +'/projects.json', true)
    };

    this.bundles = [];
    this.allBundles = [];
    this.allEnvs    = getContext('envs');
    this.allScopes  = getContext('scopes');

    /**
     * Initialises the Config singleton: loads framework port/project files,
     * delegates to `Env.load` and `Host.setMaster`, then calls
     * `loadBundlesConfiguration` and emits `'config#complete'` on success.
     *
     * @inner
     * @private
     * @param {object} opt - Same options passed to the outer constructor
     * @param {boolean} [contextResetNeeded]
     */
    var init =  function(opt, contextResetNeeded) {


        if ( !Config.initialized) {
            var env     = opt.env;
            var scope   = opt.scope;

            self.projectName    = opt.projectName || getContext('projectName');

            self.startingApp    = opt.startingApp;
            self.executionPath  = opt.executionPath; // project path

            self.task = opt.task || 'run'; // to be aible to filter later on non run task

            self.userConf = false;
            var pathObj = new _(self.executionPath + '/env.json', true);
            var path    = pathObj.toString();

            if ( pathObj.existsSync() ) {
                self.userConf = requireJSON(path);
                console.debug('Application config file loaded [' + path + ']');
            }
            path    = null;
            pathObj = null;

            self.Env.parent = self;
            if (env != 'undefined') self.Env.set(env);

            self.Scope.parent = self;
            if (scope != 'undefined') self.Scope.set(scope);

            self.Host.parent = self;

            //Do some checking please.. like already has a PID ?.
            //if yes, join in case of standalone.. or create a new thread.
            self.Host.setMaster(opt.startingApp);


            getConf(env, scope);
        } else {
            if (!opt) {
                return Config.instance
            } else {
                return self.getInstance(opt.startingApp)
            }
        }
    }


    /**
     * Loads framework port, reverse-port, and project JSON files, then calls
     * `Env.load` to build the merged envConf object.
     *
     * @inner
     * @private
     * @param {string} env - Environment name
     * @param {string} scope - Scope name
     */
    var getConf = function(env, scope) {

        self.env    = env;
        self.scope  = scope;
        console.debug('[CONFIG][getConf] Loading conf...');

        // framework settings
        var filename = null, content = null;

        for (let file in framework) {

            filename = framework[file];

            if ( self.isCacheless() ) {
                delete require.cache[require.resolve(filename)];
            }

            // #B934 — read with requireJSON, like the bundle's other configs: comments and a
            // trailing comma accepted with a warning. With require(), a hand-edited comma in
            // ports.json, ports.reverse.json or projects.json stopped the bundle at boot.
            // was: content = require(filename)[self.projectName] // get only related project infos
            // was: content = require(filename);
            if (file == 'project') {
                content = requireJSON(filename)[self.projectName] // get only related project infos
            } else {
                content = requireJSON(filename);
            }

            setContext('gina.'+ file, content)
        }


        self.Env.load( function(err, envConf) {

            // #B372 — the env load can fail (an unlinkable release path, most often one
            // bundle's release tree missing on the target host). Nothing consumed that
            // error before, so it either vanished or resurfaced as an opaque deref later
            // in the boot. Refuse here, through the same sink loadBundlesConfiguration
            // uses below, so the reason reaches stderr and the process exits cleanly.
            if (err) {
                var _envMsg = (err.stack||err.message);
                console.error(_envMsg);
                // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                try { fs.writeSync(2, _envMsg + '\n'); } catch (_e) { /* best-effort */ }
                setTimeout(() => {
                    process.exit(1);
                }, 0);
                return;
            }

            if ( typeof(self.Env.loaded) == 'undefined') {
                // Need to globalize some of them.
                self.envConf = envConf;

                // getting server core config
                var statusCodes     = null
                    , mime          = null
                    , encoding      = null
                ;

                try {
                    var corePath = getPath('gina').core;
                    //statusCodes = fs.readFileSync( _( corePath + '/status.codes') ).toString();
                    //statusCodes = JSON.parse(statusCodes);
                    statusCodes = requireJSON( _( corePath + '/status.codes') );
                    if ( typeof(statusCodes['_comment']) != 'undefined' )
                        delete statusCodes['_comment'];

                    mime  = fs.readFileSync(corePath + '/mime.types').toString();
                    mime  = JSON.parse(mime);
                    if ( typeof(mime['_comment']) != 'undefined' )
                        delete mime['_comment'];

                    encoding  = fs.readFileSync(corePath + '/content.encoding').toString();
                    encoding  = JSON.parse(encoding);
                    if ( typeof(encoding['_comment']) != 'undefined' )
                        delete encoding['_comment'];

                    // #B1322 — the three tables are read by a name (a file extension, a status code, a
                    // coding): each holds its own entries and nothing else, so a name it does not list
                    // is not found
                    statusCodes = Object.assign(Object.create(null), statusCodes);
                    mime        = Object.assign(Object.create(null), mime);
                    encoding    = Object.assign(Object.create(null), encoding);

                    self.envConf.core = {
                        statusCodes : statusCodes,
                        mime        : mime,
                        locales     : locales,
                        encoding    : encoding
                    };

                } catch(err) {
                    var _coreMsg = (err.stack||err.message);
                    console.error(_coreMsg);
                    // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                    try { fs.writeSync(2, _coreMsg + '\n'); } catch (_e) { /* best-effort */ }
                    process.exit(1)
                }

                loadBundlesConfiguration( function(err, file, routing) {

                    if (err) {
                        var _bundlesMsg = (err.stack||err.message);
                        console.error(_bundlesMsg);
                        // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                        try { fs.writeSync(2, _bundlesMsg + '\n'); } catch (_e) { /* best-effort */ }
                        // #B542 — retain the reason. Init is fully SYNCHRONOUS, so this
                        // branch runs INSIDE `new Config(...)` while the exit below is
                        // still only scheduled; a caller that chains `.getInstance()` in
                        // the same statement (helpers/context.js does) gets there first,
                        // with `Config.initialized` and `Config.instance` both unset.
                        // Without this, getInstance had nothing to report and invented an
                        // instance instead — see the guard in getInstance below.
                        Config.initError = err;
                        setTimeout(() => {
                            process.exit(1);
                        }, 0);
                        return;
                    }

                    if ( typeof(Config.initialized) == 'undefined' ) {
                        Config.initialized  = true;
                        self.isStandalone   = self.Host.isStandalone();
                        self.bundle         = self.startingApp;
                        Config.instance     = self
                    }


                    //logger.debug('gina', 'CONFIG:DEBUG:42', 'CONF LOADED 43', __stack);
                    self.bundlesConfiguration = {
                        env             : self.Env.get(),
                        scope           : self.Scope.get(),
                        version         : self.version,
                        conf            : self.getInstance(),
                        bundles         : self.getBundles(),
                        allBundles      : self.getAllBundles(),
                        isStandalone    : self.Host.isStandalone()
                    };

                    //console.error("found bundles ", self.bundlesConfiguration.bundles);

                    //TODO - Don't override if syntax is ok - no mixed paths.
                    //Set paths for lib. Override for now.
                    //To reset it, just delete the hidden folder.
                    var ginaPath    = opt.ginaPath
                        , libConfig = new lib.Config()
                    ;

                    libConfig.set('gina', 'locals.json', {
                        project : libConfig.getProjectName(),
                        paths : {
                            project : self.projectName,
                            gina    : ginaPath,
                            lib     : libConfig.__dirname,
                            root    : opt.executionPath,
                            env     : opt.executionPath + '/env.json',
                            tmp     : opt.executionPath + '/tmp'
                        },
                        //TODO - Replace property by bundle.
                        bundles : self.bundlesConfiguration.allBundles
                        //envs :
                    }, function(err) {
                        self.Env.loaded = true;
                        if (err != null && err != false)
                            console.error('Error found while settings up locals' + err);

                        self.emit('config#complete', err, self.bundlesConfiguration)
                    })

                }, self.startingApp);//by default.
            }
        });
    }


    /**
     * Returns the active Config instance or, when `bundle` is given, the
     * per-bundle/per-env configuration slice. Merges `gina.config` from
     * the global context if the singleton has not been fully set yet.
     *
     * @memberof module:gina/core/config
     * @param {string} [bundle] - Bundle name; omit to return the full envConf
     * @returns {object|undefined} Config instance, envConf slice, or undefined
     * @throws {Error} If initialisation aborted — the retained reason, named (#B542)
     */
    this.getInstance = function(bundle) {

        // #B542 — refuse rather than fabricate. When init aborted, `Config.instance`
        // is undefined (it is only assigned on the success branch) and the process is
        // already scheduled to exit; a caller reaching here in the meantime used to
        // fall into the merge below and get something that is not a Config back. Say
        // what actually went wrong, once, instead of a downstream TypeError that names
        // neither the bundle nor the file.
        if ( typeof(Config.initialized) == 'undefined' && Config.initError ) {
            throw new Error('[ CONFIG ] initialisation failed — '
                + (Config.initError.message || Config.initError));
        }

        if ( typeof(Config.instance) == 'undefined' && typeof(getContext('gina')) != 'undefined' ) {
            // #B542 — lib/merge returns a non-object source WHOLESALE, and the worker
            // branch of helpers/context.js puts the Config CONSTRUCTOR on `gina.config`.
            // Unguarded, that made `Config.instance === Config`, whose `.Env` is
            // undefined — the self-sustaining `Cannot set properties of undefined
            // (setting 'parent')` two lines down, which survives every later call
            // because this block's own guard then reads as satisfied.
            var _merged = merge( self, getContext('gina').config, true );
            if ( typeof(_merged) != 'object' || !_merged ) {
                throw new Error('[ CONFIG ] cannot resolve an instance: the global context holds no usable `gina.config` (got '
                    + (_merged === null ? 'null' : typeof(_merged)) + ')');
            }
            Config.instance = _merged;
            self.envConf = Config.instance.envConf
        }

        var configuration = Config.instance.envConf;

        var env = self.env || Config.instance.env;
        var scope = self.scope || Config.instance.scope;

        Config.instance.Env.parent = Config.instance;

        if (env != 'undefined')
            Config.instance.Env.set(Config.instance.env);

        if (scope != 'undefined')
            Config.instance.Scope.set(Config.instance.scope);

        Config.instance.Host.parent = Config.instance;

        //Do some checking please.. like already has a PID ?.
        //if yes, join in case of standalone.. or create a new thread.
        Config.instance.Host.setMaster(bundle);

        self = Config.instance;

        if ( typeof(bundle) != 'undefined' && typeof(configuration) != 'undefined' ) {
            try {
                //return configuration[bundle][env];
                return Config.instance || configuration[bundle][env];
            } catch (err) {
                //logger.error('gina', 'CONFIG:ERR:1', err, __stack);
                console.error(err.stack||err.message);
                return undefined
            }
        } else if ( typeof(configuration) != 'undefined' ) {
            return configuration
        } else {
            return undefined
        }
    }

    /**
     * Stores the server core configuration (status codes, MIME types, etc.)
     * for a specific bundle/env combination.
     *
     * @memberof module:gina/core/config
     * @param {string} bundle - Bundle name
     * @param {string} env - Environment name
     * @param {string} scope - Scope name
     * @param {object} conf - Core server configuration object
     * @throws {Error} When `envConf` carries no block for `bundle`/`env` — i.e.
     *                 the project's `env.json` never declared it (#B181(b)).
     *                 The boot path guards this at the `loadBundleConfig` call
     *                 site, which can refuse through its callback; this throw
     *                 is the defense-in-depth for any other caller.
     */
    this.setServerCoreConf = function(bundle, env, scope, conf) {
        self.env    = env;
        self.scope  = scope;
        // #B181(b) — a NAMED failure beats the opaque
        // `Cannot read properties of undefined (reading '<env>')` deref that
        // this line produced when env.json declared no block for the bundle.
        if ( !self.envConf[bundle] || !self.envConf[bundle][env] ) {
            throw new Error('setServerCoreConf(`'+ bundle +'`, `'+ env +'`): no env.json configuration block for this bundle/env');
        }
        self.envConf[bundle][env].server['coreConfiguration'] = conf;
    }

    /**
     * Retrieves the server core configuration for a bundle/env combination.
     * Calls `process.exit(1)` on read failure.
     *
     * @memberof module:gina/core/config
     * @param {string} bundle - Bundle name
     * @param {string} env - Environment name
     * @returns {object} Core server configuration object. Its `statusCodes`, `mime` and
     *                   `encoding` tables have no prototype: only their own entries are found (#B1322)
     */
    this.getServerCoreConf = function(bundle, env) {
        try {
            return self.envConf[bundle][env].server['coreConfiguration']
        } catch(err) {
            var _coreConfCtx = 'Could not get server core configuration for <'+ bundle +'>:<'+ env +'>';
            console.debug(_coreConfCtx);
            console.error(err.stack||err.message);
            // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
            try { fs.writeSync(2, _coreConfCtx + '\n' + (err.stack||err.message) + '\n'); } catch (_e) { /* best-effort */ }
            process.exit(1);
        }
    }

    /**
     * Environment sub-object.
     * Manages the active environment name and loads the merged env configuration
     * via `loadWithTemplate`.
     *
     * @memberof module:gina/core/config
     * @type {object}
     */
    this.Env = {
        template : getFrameworkEnvTemplate(),
        load : function(callback) {
            loadWithTemplate(this.parent.userConf, this.template, function(err, envConf) {
                // #B372 — loadWithTemplate calls back with an error and NO envConf (e.g. a
                // release path that cannot be linked). Dereferencing envConf here discarded
                // that well-formed reason — which already names the offending path — and
                // replaced it with `TypeError: Cannot set properties of undefined (setting
                // 'env')`, so the operator got an uncaughtException pointing at framework
                // internals instead of at the path they had to fix. Propagate: getConf's
                // callback turns it into a named exit(1).
                if (err) {
                    return callback(err);
                }

                self.envConf            = envConf;
                envConf.env             = self.env;
                envConf.scope           = self.scope;
                envConf.isStandalone    = self.isStandalone;

                callback(false, envConf);
            });
        },

        set : function(env) {
            this.current = env || process.env.NODE_ENV || this.template.defEnv;
        },

        /**
         * Get active env
         * @returns {String} env
         **/
        get : function() {
            return this.current
        },

        /**
         * Get env config
         *
         * Non-merged mode (`!self.isStandalone`, bundles on distinct ports):
         * returns `envConf[bundle][env]` untouched. Merged mode (every bundle
         * on the same port, one process): additionally normalises the target
         * bundle's `hostname` to the starting app's (same host:port by
         * definition). The target bundle's `content.routing` is NEVER
         * reassigned (#B137) — each bundle keeps its own table, and the
         * merged view lives in the global `envConf.routing`.
         *
         * @param {string} bundle
         * @param {string} env
         *
         * @returns {Object} json conf
         **/
        getConf : function(bundle, env) {

            if ( !self.isStandalone ) {
                if ( !bundle && typeof(self.bundle) != 'undefined' ) {
                    bundle = self.bundle
                }


                return ( typeof(self.envConf) != 'undefined' ) ? self.envConf[bundle][env]  : null;

            } else {

                if (!bundle) { // if getContext().bundle is lost .. eg.: worker context
                    var model       = (arguments.length == 1) ? bundle : model
                        , file      = ( !/node_modules/.test(__stack[1].getFileName()) ) ?  __stack[1].getFileName() : __stack[2].getFileName()
                        , a         = file.replace('.js', '').split('/')
                        , i         = a.length-1
                        , bundles   = getContext('gina').config.bundles
                        , index     = 0
                    ;

                    for (; i >= 0; --i) {
                        index = bundles.indexOf(a[i]);
                        if ( index > -1 ) {
                            bundle = bundles[index];
                            break
                        }
                    }
                }


                if ( typeof(self.envConf) != 'undefined' ) {

                    var protocol    = self.envConf[self.startingApp][env].content.settings.server.protocol || self.envConf[self.startingApp][env].server.protocol;
                    var scheme      = self.envConf[self.startingApp][env].content.settings.server.scheme || self.envConf[self.startingApp][env].server.scheme;

                    var hostname    = scheme + '://' + self.envConf[self.startingApp][env].host + ':' + self.envConf[self.startingApp][env].server.port;
                    // var isProxyHost = getContext('isProxyHost');

                    self.envConf[self.startingApp][env].hostname = hostname;

                    self.envConf[bundle][env].hostname = self.envConf[self.startingApp][env].hostname;
                    // #B137 — was: self.envConf[bundle][env].content.routing = self.envConf[self.startingApp][env].content.routing;
                    // The 2015 single-table design aliased the target bundle's routing
                    // table to the starting app's. Per-bundle `rule@bundle` keying made
                    // that pure corruption: the starting app's table cannot hold a
                    // sibling's keys, so the first cross-bundle getUrl permanently
                    // clobbered the sibling's table — every cross-bundle link rendered
                    // the literal `404:[<METHOD>]<rule>@<bundle>` marker, and merged-mode
                    // inbound statics dispatch (loadBundleConfiguration → getRouting)
                    // could match requests against the wrong bundle's table. The sibling
                    // keeps its own table; the merged view of all bundles' rules lives
                    // in the global `envConf.routing` (see setRouting).

                    if ( bundle && env ) {
                        return self.envConf[bundle][env]
                    } else if ( bundle && !env ) {
                        return self.envConf[bundle]
                    } else {
                        return self.envConf
                    }
                }

                return null
            }
        },
        getDefault : function() {
            return {
                "env"               : this.template.defEnv,
                "scope"             : this.template.defScope,
                "ext"               : this.template.defExt,
                "registeredEnvs"    : this.template.registeredEnvs
            }
        }
    }
    /**
     * @class Env Sub class
     *
     *
     * @package     Gina.Config
     * @namespace   Gina.Config.Env
     * @author      Rhinostone <contact@gina.io>
     */
    this.Scope = {
        template : getFrameworkEnvTemplate(),
        set : function(scope) {
            this.current = scope || process.env.NODE_SCOPE || this.template.defScope;
        },

        /**
         * Get active scope
         * @returns {String} scope
         **/
        get : function() {
            return this.current
        }
    }

    /**
     * Host Class
     *
     * @package    Gina.Config
     * @author     Rhinostone <contact@gina.io>
     */
    this.Host = {
        //By default.
        standaloneMode : self.isStandalone || true,
        /**
         * Set Master instance
         * @param {String} appName Application name
         * @returns {Object} instance Instance of the master node
         * */
        setMaster : function(appName) {
            if(typeof(this.master) == "undefined" && this.master !== "") {
                this.master = appName
            }
        },
        /**
         * Get Master instance
         * @returns {Object} instance Instance of the master node
         * */
        getMaster : function() {
            return this.master
        },
        isStandalone : function() {
            return this.standaloneMode
        }
    }

    /**
     * Recursively merges `content` into `confObject` at the dotted path
     * described by `section` (e.g. `'server.options'`).
     *
     * @inner
     * @private
     * @param {object} confObject - Target configuration object to merge into
     * @param {string|string[]} section - Dot-separated path string or pre-split array
     * @param {*} content - Value to merge at the target path
     * @param {number} [i=0] - Current recursion depth (internal)
     */
    var mergeConfig = function(confObject, section, content, i) {

        if (!Array.isArray(section)) {
            if (section != '') {
                section = section.split(/\./g);
            } else {
                section = []
            }
        }

        if ( typeof(i) == 'undefined' ) {
            i = 0
        }

        if (!section.length) { // nothing to do here
            confObject = merge(content, confObject);
            return
        }
        // done
        if (i == section.length) {
            return
        }

        if ( typeof(confObject[ section[i] ]) == 'undefined' ) {
            confObject[ section[i] ] = {};
        }

        if (i == section.length-1) {
            confObject[ section[i] ] =  merge(content, confObject[ section[i] ])
        }

        mergeConfig(confObject[ section[i] ], section, content, i+1)

    }

    //  TODO - replace `bundle`@`project` in `server.response.header['access-control-allow-origin']`
    // This will allow replacement of variables before the bundle is loaded, saving some time while routing
    // var getAllProjects = function(env) {
    //     var projectConfigPath        = _(GINA_HOMEDIR + '/projects.json', true)
    //         , projectsList      = []
    //         , projects          = requireJSON(projectConfigPath)
    //         , p                 = 0
    //         , bundlesInfosPath  = _(GINA_HOMEDIR + '/ports.reverse.json', true)
    //         , bundlesInfos      = requireJSON(bundlesInfosPath)
    //     ;
    //     for (let project in projects) {
    //         projectsList[p] = {
    //             name    : project,
    //             bundles : {}
    //         }
    //         let b = 0;
    //         for (let location in bundlesInfos) {
    //             if ( new RegExp('/@'+ project +'$/').test(location) ) {
    //                 let bundle = location.split('@')[0];
    //                 projectsList[p].bundles[bundle] = {}
    //                 b++;
    //             }
    //         }

    //         p++;
    //     }
    // }

    /**
     * Whether a manifest bundle entry is deployed in the given scope.
     *
     * `bundles[<name>].scopes` is an OPTIONAL allow-list of scope names — the
     * same semantics as a route's rule-level `scopes`: the key ABSENT (or null)
     * means every scope (back-compat, the historical behaviour), an empty array
     * means no scope at all (the bundle is parked), and a non-array is INVALID —
     * callers fail fast on that shape with a named error before relying on this
     * predicate, which returns false for it only as a defensive default.
     *
     * A twin of this predicate lives in `core/gna.js` (the mount-resolution
     * path runs before Config and cannot reach this closure) — keep the two
     * in sync.
     *
     * @inner
     * @private
     * @param {object} bundleEntry - The bundle's `manifest.json` entry (`bundles[<name>]`)
     * @param {string} scopeName - Scope being booted/loaded
     * @returns {boolean} `true` when the bundle is deployed in `scopeName`
     */
    var isBundleDeployedInScope = function(bundleEntry, scopeName) {
        if ( !bundleEntry || typeof(bundleEntry.scopes) == 'undefined' || bundleEntry.scopes === null ) {
            return true;
        }
        if ( !Array.isArray(bundleEntry.scopes) ) {
            return false;
        }
        return bundleEntry.scopes.indexOf(scopeName) > -1;
    }

    /**
     * Merges the user's project config (`userConf`) against the framework's
     * `env.json` template, resolving port assignments, bundle paths, model
     * paths, and hostname substitutions for every bundle/env/scope combination.
     * Calls `callback(false, mergedConf)` on success.
     *
     * @inner
     * @private
     * @param {object} userConf - Raw parsed project config object
     * @param {object} template - Framework env template (from `core/template/conf/env.json`)
     * @param {function} callback - `function(err, mergedConf)`
     */
    var loadWithTemplate = function(userConf, template, callback) {

        var content     = userConf,
            //if nothing to merge.
            newContent = JSON.parse( JSON.stringify(content) )
        ;

        var isStandalone    = true,
            masterPort      = null,
            appPort         = null,
            // env             = self.Env.get(),
            env             = (typeof(process.env.NODE_ENV) != 'undefined' ) ? process.env.NODE_ENV: self.Env.get(),
            envIsDev        = ( /^true$/i.test(process.env.NODE_ENV_IS_DEV) ) ? true : false,
            // scope           = self.Scope.get(),
            scope           = (typeof(process.env.NODE_SCOPE) != 'undefined' ) ? process.env.NODE_SCOPE: self.Scope.get(),
            scopeIsLocal    = ( /^true$/i.test(process.env.NODE_SCOPE_IS_LOCAL) ) ? true : false,
            appsPath        = '',
            modelsPath      = '',
            projectPath     = '',
            ctx             = getContext('gina'),
            projectConf     = ctx.project,
            portsReverse    = ctx.portsReverse
        ;
        console.debug('[CONFIG] Reading env: '+ env);
        console.debug('[CONFIG] Reading scope: '+ scope);

        if (!self.projectName) {
            self.projectName = ctx.config.projectName
        }

        // Pushing default app first.
        self.bundles.push(self.startingApp);//This is a JSON.push.
        var root        = new _(self.executionPath).toUnixStyle()
            , manifest  = null
            , pkg       = null
        ;
        try {
            manifest = requireJSON(_(root + '/manifest.json', true));
            pkg = manifest.bundles;
            // by default but may be overriden
            masterPort = portsReverse[self.startingApp+'@'+self.projectName][env][projectConf.def_protocol][projectConf.def_scheme]
        } catch (err) {
            console.error(err.stack);

            return callback(err);
        }

        // #B373 — the STARTING bundle is a special case: skipping it would leave the
        // boot with no bundle to serve and it would die further down in the #B181(b)
        // env.json guard, whose message describes the wrong cause entirely. Refuse
        // here instead, naming the scope and the one-line remedy. Reaches exit(1)
        // through the same sink #B372 installed on this callback.
        if (
            typeof(pkg) != 'undefined' && pkg !== null
            && typeof(pkg[self.startingApp]) != 'undefined'
            && !isBundleDeployedInScope(pkg[self.startingApp], scope)
        ) {
            let _startingScopeError = new Error(
                '[ scope ] cannot start `'+ self.startingApp +'` in scope `'+ scope +'`: the bundle is not deployed there. '
                + '`bundles.'+ self.startingApp +'.scopes` in manifest.json declares '
                + ( Array.isArray(pkg[self.startingApp].scopes) && pkg[self.startingApp].scopes.length
                        ? '`'+ pkg[self.startingApp].scopes.join('`, `') +'`'
                        : 'no scope at all' )
                + '. Add `'+ scope +'` to that list, or start the bundle in a scope it belongs to.'
            );
            return callback(_startingScopeError);
        }


        // For each app.
        var isCacheless         = self.isCacheless()
            , bundleSettings    = null
            , bundHasSettings   = true
            , bundlesPath       = getPath('bundles') // symlink handled
            , protocol          = null
            , scheme            = null
            , p                 = null
        ;

        // Getting bundle config files
        var configFiles     = null
            , appPath       = null
            , jsonFile      = null
            , e             = null
            , tmpSettings   = null
            , filesList     = {}
            , files         = {}
        ;


        var version = null, middleware = null;
        try {
            self.version    = version = require(_(getPath('gina').root +'/package.json' )).version;
            // #B10 fix: moved before MIDDLEWARE read so ${version} substitution always works
            // even in environments where the MIDDLEWARE file is absent (e.g. containers).
            setContext('gina.version', version);

            var _middlewarePath = _( getEnvVar('GINA_FRAMEWORK_DIR') + '/MIDDLEWARE', true);
            if ( fs.existsSync(_middlewarePath) ) {
                self.middleware = middleware = fs.readFileSync(_middlewarePath).toString() || 'none';
            } else {
                self.middleware = middleware = 'none';
            }
            setContext('gina.middleware', middleware);

        } catch (err) {
            console.debug(err.stack)
        }

        for (let app in content) {
            //Checking if genuine app.
            console.debug('[CONFIG] Checking if application [ '+ app +' ] is registered ');
            if ( typeof(pkg[app]) == 'undefined' ) {
                console.debug('[CONFIG] Skipping app [ '+ app +' ]; not registered ...');
                continue;
            }

            // #B373 — per-scope deployment. `bundles[<name>].scopes` is an optional
            // allow-list: absent means every scope (back-compat), so this can only
            // skip a bundle whose manifest OPTS OUT of the scope being booted. A
            // non-array is a manifest error, not an opt-out — refuse rather than
            // silently parking the bundle everywhere.
            if ( typeof(pkg[app].scopes) != 'undefined' && pkg[app].scopes !== null && !Array.isArray(pkg[app].scopes) ) {
                let _scopesTypeError = new Error('[ manifest ] `bundles.'+ app +'.scopes` must be an array of scope names (got '+ typeof(pkg[app].scopes) +'). Remove the key to deploy `'+ app +'` in every scope, or list the scopes it belongs to.');
                return callback(_scopesTypeError);
            }
            if ( !isBundleDeployedInScope(pkg[app], scope) ) {
                // Say so rather than letting the bundle vanish from the boot with
                // nothing explaining why — the #B183 skipped-sibling lesson.
                console.warn('[CONFIG] Skipping bundle [ '+ app +' ]: not deployed in scope `'+ scope +'` (declared scopes: '+ (pkg[app].scopes.length ? '`'+ pkg[app].scopes.join('`, `') +'`' : 'none') +'). Add `'+ scope +'` to `bundles.'+ app +'.scopes` in manifest.json to deploy it here.');
                continue;
            }

            appPath = _(root +'/'+ pkg[app].link, true);
            console.debug('[CONFIG] Checking appPath [ '+ appPath +' ] ');
            // #B381 — this loop runs for EVERY declared bundle on EVERY config
            // load, and it used to unlink-then-recreate each bundle's link in
            // two non-atomic steps: with N processes sharing one project tree
            // that is N×M unserialised rewrites of the same names, and a lost
            // race aborted the whole shared config load. ensureSymlinkSync()
            // keeps a correct link untouched — the steady-state load now
            // writes nothing — and publishes a wrong/missing one atomically.
            // was:
            // let targetAppPathObj = new _(appPath, true);
            // if ( targetAppPathObj.existsSync() ) {
            //     targetAppPathObj.rmSync()
            // }
            let targetAppPathObj = null;
            try {
                if (envIsDev) {
                    targetAppPathObj = new _(root +'/'+ pkg[app].src, true);
                    console.debug('[CONFIG][env:'+env+'][envIsDev:'+ envIsDev +'] Linking ['+ targetAppPathObj.toString() +'] to [ '+ appPath +' ] ');
                    targetAppPathObj.ensureSymlinkSync(appPath);
                } else {
                    targetAppPathObj = new _(root +'/'+ pkg[app].releases[scope][env].target, true);
                    console.debug('[CONFIG][env'+env+'][envIsDev:'+ envIsDev +'] Linking ['+ targetAppPathObj.toString() +'] to [ '+ appPath +' ] ');
                    targetAppPathObj.ensureSymlinkSync(appPath);
                }
            } catch (releaseError) {
                console.error('[ releaseError ] ', releaseError);
                // #B372 — name the bundle, env and scope. One bundle's unlinkable release
                // tree aborts the SHARED config load for every bundle in the project, so
                // "which one?" is the operator's first question and the loop already knows.
                // `targetAppPathObj` is deliberately not reported: when the throw comes from
                // `pkg[app].releases[scope][env]` itself, the assignment above never ran and
                // the object still holds the LINK path, so reporting it names the wrong file.
                // The underlying message does name the real one (ENOENT carries the path).
                let _releaseError = new Error('[ releaseError ] bundle: `'+ app +'` (env: `'+ env +'`, scope: `'+ scope +'`), link: '+ appPath +' — '+ (releaseError.message || releaseError) );
                return callback(_releaseError);
            }
            targetAppPathObj = null;





            // if ( self.task == 'run' && !self.isCacheless() ) {
            //     appPath = _(newContent[app][env].bundlesPath + '/' + app)
            // } else { //getting src path instead
            //     appPath = _(newContent[app][env].sources + '/' + app);
            //     newContent[app][env].bundlesPath = newContent[app][env].sources;
            // }
            tmpSettings = {};

            if ( typeof(content[app][env]) != "undefined" ) {
                // #B183 — this assignment MUST stay inside the guard. `newContent`
                // is a deep clone of `content` (see its declaration at the top of
                // this function), so `newContent[app][env]` is undefined for
                // exactly the apps this guard rejects: an app declared in the
                // project env.json but NOT for the env being started. Assigning it
                // one line earlier — outside the guard meant to protect it — threw
                // an opaque `TypeError: Cannot set properties of undefined (setting
                // 'bundlesPath')` and killed the boot at exit 143, ~750 lines before
                // the #B181(b) refusal that names the bundle, the env and the
                // env.json path could ever fire.
                newContent[app][env].bundlesPath = bundlesPath;
                try {
                    // reverted: async readdir (#P33) breaks synchronous Config init contract
                    configFiles = fs.readdirSync(_(appPath + '/config'));
                } catch (mountingError) {
                    //console.emerg('Dependency bundle config not found for `'+ app +'/'+ env +'`: trying to load on the fly from src');
                    console.warn('[CONFIG] Dependency bundle config not found for `'+ app +'/'+ env +'`: trying to load on the fly from src');
                    let appSrcPath = _(root +'/'+ pkg[app].src, true);
                    try {
                        // reverted: async readdir (#P33) breaks synchronous Config init contract
                        configFiles = fs.readdirSync(_(appSrcPath + '/config'));
                    } catch (srcReadErr) {
                        // #B542 — the last-chance branch: the release tree had no
                        // readable config/ and neither does the source tree. Report
                        // BOTH paths. `appPath` still holds the release link here
                        // (the `appPath = appSrcPath` reassignment is below), so the
                        // operator sees exactly what was tried and in what order,
                        // instead of a bare ENOENT naming only the second attempt.
                        let _noConfigMsg = '[ ' + app + ' ][ ' + env + ' ] no readable config/ in the release tree ('
                            + appPath + ') nor in the source tree (' + appSrcPath + ') — '
                            + (srcReadErr.message || srcReadErr) + '; refusing to start';
                        console.error(_noConfigMsg);
                        // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                        try { fs.writeSync(2, _noConfigMsg + '\n'); } catch (_e) { /* best-effort */ }
                        return callback(new Error(_noConfigMsg));
                    }
                    // #B542 — this fallback is PER-APP and must stay per-app. It used to
                    // do two things that outlived the one bundle it was recovering:
                    //
                    //   1. `setPath('bundles', _(appSrcPath, true))` wrote this ONE
                    //      bundle's own directory into the process-global `bundles`
                    //      registry, which every other writer (gna.js, helpers/context.js)
                    //      and reader (this function's own `bundlesPath` initialiser,
                    //      lib/proc.js's unmount) treats as the CONTAINER of all
                    //      bundles. Nothing restored it. It is not load-bearing here —
                    //      `appPath = appSrcPath` on the next line is what makes the
                    //      src config readable — so it is simply gone.
                    //   2. `= bundlesPath =` reassigned the function-scoped loop local
                    //      declared at the top of loadWithTemplate, which the guarded
                    //      assignment above hands to every LATER app in this same loop.
                    //      One bundle whose release tree carries no config/ therefore
                    //      rewrote the config root of every bundle walked after it: in
                    //      a non-dev env they silently loaded their SRC config instead
                    //      of their release config, or died on a spliced path with an
                    //      unnamed ENOENT.
                    //
                    // The old value was also computed by stripping `'/'+ app` from the
                    // path with an UNANCHORED, UNESCAPED RegExp keyed on the manifest
                    // KEY while the path carries the src DIRNAME — so it silently
                    // produced a wrong path whenever the two differ, whenever the
                    // project path contains the bundle's name earlier (`/demo` inside
                    // `/demo-x` is stripped first), or whenever the name carries a
                    // regex metacharacter. `path.dirname()` answers the same question
                    // ("which directory contains this bundle?") without any of that.
                    appPath = appSrcPath;
                    newContent[app][env].bundlesPath = path.dirname(appSrcPath);
                    console.warn('[CONFIG] Dependency bundle config loaded from '+ appSrcPath);
                }


                appsPath    = (typeof(content[app][env]['bundlesPath']) != 'undefined')
                        ? content[app][env].bundlesPath
                        : template["${bundle}"]["${env}"].bundlesPath
                ;
                // Preprocessing settings
                for (let c = 0, cLen = configFiles.length; c < cLen; ++c) {
                    let foundEnvVersion = false;
                    let fName = configFiles[c];
                    // settings only !
                    if ( !/^settings\./.test(fName) ) {
                        continue;
                    }


                    if (
                        /^\./.test(fName)
                        // || new RegExp('\.'+ env +'\.json$').test(fName)
                        || !/\.json$/.test(fName)
                    ) {
                        continue;
                    }


                    // #B784 — `settings[.<section>][.<env>].json`: strip the `.<env>` suffix BEFORE
                    // the `settings.` prefix. Prefix-first left `settings.<env>.json` with no leading
                    // dot for the env strip, so the whole file nested under a `<env>` key and never
                    // reached the top level. A file for ANOTHER env keeps its suffix in the section
                    // (`server.cache.dev` under prod) and stays inert, as documented.
                    foundEnvVersion     = new RegExp('\\.'+ env +'\\.json$').test(fName);
                    let name            = fName.replace(new RegExp('\\.'+ env +'\\.json$'), '').replace(/\.json$/, '');
                    let fNameWithNoExt  = fName.replace(/\.json$/, '');
                    let section = fNameWithNoExt.replace(new RegExp('\\.'+ env +'$'), '').replace(/(^settings\.|^settings$)/, '');

                    if (/\-/.test(name)) {
                        name = name.replace(/-([a-z])/g, function(g) { return g[1].toUpperCase(); })
                    }
                    filesList[name] = fName;
                    // handle registered config files
                    let main = fName;
                    // let tmp = fName.replace(/.json/, '.' + env + '.json'); // env version
                    files[name] = ( typeof(files[name]) != 'undefined' ) ? files[name] : {};
                    let fileContent = files[name];
                    // let filename = _(appPath + '/config/' + tmp);
                    let filenameObj = new _(appPath + '/config/' + main, true);
                    let filename    = filenameObj.toString();

                    exists = filenameObj.existsSync();
                    // loading env if exists
                    if ( self.isCacheless() ) {
                        if (exists) {
                            try {
                                delete require.cache[require.resolve(_(filename, true))];
                            } catch (_cacheErr) {
                                // requireJSON reads via fs.readFileSync and evicts its own cache.
                                // Filesystem races (e.g. OrbStack bind mount) can make require.resolve()
                                // throw EINVAL on readlink for freshly re-symlinked bundles dirs — non-fatal.
                            }
                        }
                    }
                    // if (new RegExp('\.'+ env +'\.json$').test(fName)) {
                    //     foundEnvVersion = true;
                    // }
                    try {
                        if (exists) {
                            jsonFile = requireJSON(_(filename, true));
                            if (Array.isArray(jsonFile) && !Array.isArray(fileContent) && !Object.keys(fileContent).length) {
                                fileContent = []
                            }
                            // Fixed priority to env version and/or extended.description if found
                            fileContent = merge(jsonFile, fileContent);
                        }
                    } catch (_err) {
                        if (exists) {
                            return callback(new Error('[ ' + filename + ' ] is malformed !!'))
                        }
                        fileContent = undefined;
                    }
                    // loading main
                    filenameObj = new _(appPath + '/config/' + main, true);
                    filename    = filenameObj.toString();
                    exists      = filenameObj.existsSync();
                    //Can't do anything without.
                    try {

                        if (isCacheless && exists) {
                            try {
                                delete require.cache[require.resolve(_(filename, true))];
                            } catch (_cacheErr) {
                                // See note above — EINVAL/ENOENT on require.resolve from symlink races is non-fatal.
                            }
                        }

                        if (exists) {
                            jsonFile = requireJSON(_(filename, true));
                            if (Array.isArray(jsonFile) && !Array.isArray(fileContent) && !Object.keys(fileContent).length) {
                                fileContent = []
                            }
                            //fileContent = merge(fileContent, jsonFile);
                            // Fixed priority to env version and/or extended.description if found
                            fileContent = merge(jsonFile, fileContent);
                        } else {
                            console.warn('[ ' + app + ' ] [ ' + env + ' ]' + new Error('[ ' + filename + ' ] not found'));
                        }
                    } catch (_err) {

                        if ( exists ) {
                            let e = '[ ' + filename + ' ] is malformed !!\n\r' + (_err.stack || _err.message);
                            console.error(e);
                            return callback(new Error(e))
                        }

                        fileContent = undefined;
                    }

                    // tmp settings - because we need it now
                    if (section != '' ) {
                        if (/\-/.test(section)) {
                            section = section.replace(/-([a-z])/g, function(g) { return g[1].toUpperCase(); })
                        }
                        mergeConfig(tmpSettings, section, fileContent );
                    } else if ( foundEnvVersion && fileContent && typeof(fileContent) === 'object' ) {
                        // #B784 — the env version of the whole-settings file wins over `settings.json`
                        // whatever the directory order: lib/merge is fill-only, the target wins.
                        tmpSettings = merge(fileContent, tmpSettings);
                    } else {
                        tmpSettings = merge(tmpSettings, fileContent);
                    }


                } //EO for (let c = 0, cLen = configFiles.length; c < cLen; ++c) {

                bundleSettings = tmpSettings;
                // reused and deleted in `loadBundleConfig()`
                bundleSettings.tmpSettingFileContent = JSON.clone(bundleSettings);
                newContent[app][env] = merge(bundleSettings, newContent[app][env]);
                // completing with missing props
                var defaultSettings = JSON.clone(requireJSON( getEnvVar('GINA_FRAMEWORK_DIR') +'/core/template/conf/settings.json'));
                // Patch locale section with system-detected values set by framework init
                var _defCulture = getEnvVar('GINA_CULTURE') || 'en_CM';
                var _defLang    = _defCulture.split('_')[0];              // 'en'
                var _defCountry = (_defCulture.split('_')[1] || '').toUpperCase(); // 'CM'
                if (defaultSettings.locale) {
                    // Look up country data from the built-in locale database
                    var _countryData = null;
                    try {
                        var _regionDb = require(getEnvVar('GINA_FRAMEWORK_DIR') + '/core/locales/dist/region/' + _defLang + '.json');
                        _countryData = _regionDb.filter(function(r) { return r.isoShort === _defCountry; })[0] || null;
                    } catch(e) {
                        try {
                            var _regionDb = require(getEnvVar('GINA_FRAMEWORK_DIR') + '/core/locales/dist/region/en.json');
                            _countryData = _regionDb.filter(function(r) { return r.isoShort === _defCountry; })[0] || null;
                        } catch(e2) {}
                    }
                    // preferedLanguages: use the country's actual language list when available
                    defaultSettings.locale.preferedLanguages = (_countryData && _countryData.languages && _countryData.languages.length)
                        ? _countryData.languages
                        : [ _defCulture.replace('_', '-') ];
                    defaultSettings.locale.region = _defCountry || _defCulture;
                    // currency: from locale database
                    if (_countryData && _countryData.currency && _countryData.currency.alphacode) {
                        defaultSettings.locale.currency.code = _countryData.currency.alphacode.toLowerCase();
                    }
                    // measurementUnits + temperature: exception lists (only 3 countries use imperial)
                    var _imperialCountries   = ['US', 'LR', 'MM'];
                    var _fahrenheitCountries = ['US', 'BS', 'KY', 'PW'];
                    defaultSettings.locale.measurementUnits = _imperialCountries.indexOf(_defCountry) > -1 ? 'imperial' : 'metric';
                    defaultSettings.locale.temperature      = _fahrenheitCountries.indexOf(_defCountry) > -1 ? 'fahrenheit' : 'celsius';
                    // dateFormat.short, 24HourTimeFormat, firstDayOfWeek: from Intl
                    if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat.prototype.formatToParts === 'function') {
                        var _refDate = new Date(2013, 3, 5);
                        var _dateParts = Intl.DateTimeFormat(_defCulture.replace('_', '-'), {
                            year: 'numeric', month: '2-digit', day: '2-digit'
                        }).formatToParts(_refDate);
                        defaultSettings.locale.dateFormat.short = _dateParts.map(function(p) {
                            if (p.type === 'year')  return 'yyyy';
                            if (p.type === 'month') return 'mm';
                            if (p.type === 'day')   return 'dd';
                            return p.value.replace(/[^\x20-\x7E]/g, '');
                        }).join('');
                        defaultSettings.locale['24HourTimeFormat'] = !Intl.DateTimeFormat(
                            _defCulture.replace('_', '-'), { hour: 'numeric' }
                        ).resolvedOptions().hour12;
                        // firstDayOfWeek: from Intl.Locale.getWeekInfo() — 1=Mon … 7=Sun
                        try {
                            var _weekInfo = new Intl.Locale(_defCulture.replace('_', '-')).getWeekInfo();
                            if (_weekInfo && typeof _weekInfo.firstDay !== 'undefined') {
                                defaultSettings.locale.firstDayOfWeek = _weekInfo.firstDay;
                            }
                        } catch(e) {}
                    }
                }
                newContent[app][env] = merge(newContent[app][env], defaultSettings);



                // setting protocol & port
                if ( typeof(portsReverse[app+'@'+self.projectName]) == 'undefined' )
                    continue;

                if (
                    pkg[app] != 'undefined' && pkg[app]['src'] != 'undefined' && self.isCacheless()
                ) {
                    p = _(pkg[app].src);
                    content[app][env]['bundlesPath'] = "{executionPath}/"+ p.replace('/' + app, '');
                } else {
                    p = ( typeof(pkg[app].link) != 'undefined' ) ? _(pkg[app].link) : _(pkg[app].releases[scope][env].target);
                    content[app][env]['bundlesPath'] = "{executionPath}/"+ p.replace('/' + app, '');
                }
                p = null;

                appsPath = (typeof(content[app][env]['bundlesPath']) != 'undefined')
                    ? content[app][env].bundlesPath
                    : template["${bundle}"]["${env}"].bundlesPath;



                modelsPath = (typeof(content[app][env]['modelsPath']) != 'undefined')
                    ?  content[app][env].modelsPath
                    :  template["${bundle}"]["${env}"].modelsPath;

                projectPath = (typeof(content[app][env]['projectPath']) != 'undefined')
                    ?  content[app][env].projectPath
                    :  template["${bundle}"]["${env}"].projectPath;




                // just in case someone removes the settings.server.json
                if ( typeof(newContent[app][env].server ) == 'undefined' ) {
                    newContent[app][env].server = {}
                }

                // getting server protocol: bundle settings first, if not available ->W project's config
                // If the users has set a different protocol in its /config/settings.json, it will override the project protocol
                // at server init (see server.js)

                // by default
                if ( typeof(newContent[app][env].server.scope) == 'undefined' ) {
                    newContent[app][env].server.scope = projectConf.def_scope; // from ~/.gina/projects.json
                }
                newContent[app][env].server.scopeIsLocal = (projectConf.def_scope == projectConf.local_scope) ? true : false; // from ~/.gina/projects.json
                newContent[app][env].server.scopeIsProduction = (projectConf.def_scope == projectConf.production_scope) ? true : false; // from ~/.gina/projects.json

                if ( typeof(newContent[app][env].server.protocol) == 'undefined' ) {
                    //newContent[app][env].server.protocol = ( bundHasSettings && typeof(bundleSettings.server) != 'undefined' && typeof(bundleSettings.server.protocol) != 'undefined' ) ? bundleSettings.server.protocol : projectConf.def_protocol; // from ~/.gina/projects.json
                    newContent[app][env].server.protocol = projectConf.def_protocol; // from ~/.gina/projects.json
                }
                newContent[app][env].server.protocolShort = newContent[app][env].server.protocol.split(/\./)[0];

                if ( typeof(newContent[app][env].server.scheme) == 'undefined' ) {
                    //newContent[app][env].server.scheme = ( bundHasSettings && typeof(bundleSettings.server) != 'undefined' && typeof(bundleSettings.server.scheme) != 'undefined' ) ? bundleSettings.server.scheme : projectConf.def_scheme; // from ~/.gina/projects.json
                    newContent[app][env].server.scheme = projectConf.def_scheme; // from ~/.gina/projects.json
                }

                // getting server port
                if ( typeof (newContent[app][env].port) == 'undefined' ) {
                    newContent[app][env].port = {}
                }

                if ( typeof (newContent[app][env].port[ newContent[app][env].server.protocol ]) == 'undefined' ) {
                    newContent[app][env].port[ newContent[app][env].server.protocol ] = {}
                }

                if ( typeof (newContent[app][env].port[ newContent[app][env].server.protocol ][ newContent[app][env].server.scheme ]) == 'undefined' ) {
                    newContent[app][env].port[ newContent[app][env].server.protocol ][ newContent[app][env].server.scheme ] = {}
                }

                newContent[app][env].server.port = portsReverse[ app +'@'+ self.projectName ][env][projectConf.def_protocol][projectConf.def_scheme];
                try {
                    appPort = portsReverse[app+'@'+self.projectName][env][ newContent[app][env].server.protocol ][ newContent[app][env].server.scheme ];
                } catch (err) {
                    console.emerg('[CONFIG][ settings.server.protocol ] Protocol or scheme settings inconsistency found in `'+ app +'/config/settings`. To fix this, try to run `gina project:import @'+ self.projectName +' --path='+  projectConf.path +'`\n\r'+ err.stack);
                    // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                    try { fs.writeSync(2, '[CONFIG][ settings.server.protocol ] Protocol or scheme settings inconsistency for `'+ app +'` — run `gina project:import @'+ self.projectName +'`\n'+ (err.stack||err.message) + '\n'); } catch (_e) { /* best-effort */ }
                    process.exit(1)
                }
                //I had to for this one...
                appsPath = appsPath.replace(/\{executionPath\}/g, root);
                let appsPathObj = new _(appsPath, true);
                //console.log("My env ", env, self.executionPath, JSON.stringify(template, null, '\t') );
                //Existing app and port sharing => != isStandalone.
                if ( !appsPathObj.existsSync() ) {
                    appsPathObj.mkdirSync()
                }
                appsPathObj = null;


                newContent[app][env].port[ newContent[app][env].server.protocol ][ newContent[app][env].server.scheme ] = appPort;



                //Check if isStandalone or shared instance
                if (appPort != masterPort) {
                    isStandalone = false;
                    self.Host.standaloneMode = isStandalone
                } else if (app != self.startingApp) {
                    self.bundles.push(app)
                }
                self.allBundles.push(app);

                //Mergin user's & template.
                newContent[app][env] = merge(
                    newContent[app][env],
                    JSON.parse( JSON.stringify(template["${bundle}"]["${env}"]))//only copy of it.
                );


                if (!newContent[app][env].executionPath) {
                    newContent[app][env].executionPath = root
                }

                // Constants to be exposed in configuration files.
                // Variables replace. Compare with gina/core/template/conf/env.json.
                // Defining root domain (TLD or SLD)
                // by default
                // var hostFQDN = await domainLib.getFQDN() || os.hostname();
                // console.debug('[CONFIG]['+ app +'][loadWithTemplate][FQDN] Setting Host FQDN from `'+ newContent[app][env].host +'` => `'+ self.hostFQDN);
                let rootDomain = domainLib.getRootDomain(os.hostname()).value;
                // if (
                //     typeof(newContent[app][env].host) != 'undefined'
                //     && self.startingApp == app
                //     && new RegExp('^'+ app + '-').test(newContent[app][env].host)
                //     && newContent[app][env].host != hostFQDN
                // ) {
                //     console.debug('[CONFIG]['+ app +'][loadWithTemplate] Auto HOST MODE ON: retrieving current host FQDN.');
                //     // Get fqdn (equivalent of `hostname --fqdn` command line)
                //     try {
                //         newContent[app][env].host = hostFQDN;
                //         console.info('[CONFIG]['+ app +'][loadWithTemplate][FQDN] Host set as `'+ self.hostFQDN +'`');
                //     } catch (fqdnErr) {
                //         console.emerg('[CONFIG]['+ app +'][loadWithTemplate][FQDN] Check you `/etc/hosts` or check your hostname by running `hostname --fqdn` \n\r'+ fqdnErr.stack);
                //         process.exit(1)
                //     }
                // }
                // if overrided by the project `manifest.json`: meaning all bundles belong to the same TLD or SLD



                if ( typeof(manifest.rootDomain) != 'undefined' ) {
                    rootDomain = manifest.rootDomain;
                }
                // if overrided by the project/env/bundle `env.json` or `bundle/config/settings.server.json`: meaning the bundles belong to a specific TLD or SLD
                if ( typeof(newContent[app][env].rootDomain) != 'undefined' && newContent[app][env].rootDomain != '' ) {
                    rootDomain = newContent[app][env].rootDomain;
                }
                // custom override: user entry in the project/env/bundle `env.json` or `bundle/config/settings.server.json`
                // replaced: /\{rootDomain\}/ — also handle ${rootDomain} format after W2 migration (#W2)
                if (!/\$?\{rootDomain\}/.test(newContent[app][env].host) ) {
                    rootDomain = domainLib.getRootDomain(newContent[app][env].host).value;
                }
                newContent[app][env].rootDomain = rootDomain;
                // if ( /^true$/i.test( getContext('isProxyHost') ) ) {
                //     newContent[app][env].rootDomain = rootDomain = domainLib.getRootDomain(process.gina.PROXY_HOST).value;
                // }

                if ( typeof(newContent[app][env].homedir) == 'undefined' ) {
                    newContent[app][env].homedir = template.homedir;
                }
                if ( typeof(newContent[app][env].projectName) == 'undefined' ) {
                    newContent[app][env].projectName = self.projectName;
                }

                // #B181(a) — `host` is the one key the substitution dictionary below
                // reads off this block that a project can only supply from its own
                // env.json; the framework template now carries the same `localhost`
                // default the CLI writes, so a partial block resolves instead of
                // leaving `${host}` unsubstituted inside the credentials paths.
                // Report the omission rather than defaulting silently — and test the
                // RAW `content` block, since the merged one always carries the
                // default by this point and could never satisfy the condition.
                if ( typeof(content[app][env].host) == 'undefined' ) {
                    console.warn('[CONFIG]['+ app +']['+ env +'] no `host` declared in the project env.json — defaulting to `'+ newContent[app][env].host +'`');
                }



                // replacement for {bundle}@{project}
                let reps = {
                    "frameworkDir"          : getEnvVar('GINA_FRAMEWORK_DIR'),
                    "executionPath"         : root,
                    "projectName"           : self.projectName,
                    "projectPath"           : projectPath,
                    "projectVersion"        : manifest.version,
                    "projectVersionMajor"   : manifest.version.split(/\./g)[0],
                    "homedir"               : newContent[app][env].homedir,
                    "bundlesPath"           : appsPath,
                    "modelsPath"            : modelsPath,
                    "bundle"                : app,
                    "env"                   : env,
                    "scope"                 : scope,
                    "logsPath"              : newContent[app][env].logsPath,
                    "tmpPath"               : newContent[app][env].tmpPath,
                    "cachePath"             : newContent[app][env].cachePath,
                    "sharedPath"            : newContent[app][env].sharedPath,
                    "templatesPath"         : newContent[app][env].templatesPath,
                    "rootDomain"            : rootDomain,
                    "host"                  : newContent[app][env].host,
                    "scheme"                : newContent[app][env].server.scheme,
                    "version"               : version
                };

                for (let _contant in process.gina) {
                    reps[_contant] = process.gina[_contant];
                }

                bundleSettings = null;
                try {

                    if (
                        typeof(newContent[app][env].host) != 'undefined'
                        && newContent[app][env].host != ''
                    ) {
                        // TODO - Override for kubernetes replicas: (os.hostname() + rootDomain) != newContent[app][env].host
                        // eg.: web2-prod-myproject-beta VS web-prod-myproject-beta

                        newContent[app][env].host = whisper(reps, newContent[app][env].host);
                    }

                    // if ( typeof(newContent[app][env].host_if_dns_resolution) != 'undefined' ) {
                    //     newContent[app][env].host_if_dns_resolution = whisper(reps, newContent[app][env].host_if_dns_resolution);
                    //     if ( newContent[app][env].host != newContent[app][env].host_if_dns_resolution ) {
                    //         newContent[app][env].host = newContent[app][env].host_if_dns_resolution;
                    //     }
                    // }

                    if (
                        typeof(newContent[app][env].rootDomain) != 'undefined'
                        && newContent[app][env].rootDomain != ''
                    ) {
                        newContent[app][env].rootDomain = whisper(reps, newContent[app][env].rootDomain);
                    }

                    newContent = whisper(reps, newContent);
                } catch(contentErr) {
                    console.emerg(contentErr.stack);
                    return;
                }

            } else {
                //Else not in the scenario.
                // #B183 — the app IS declared in the project env.json, but not for
                // the env being started, so it is skipped here. Say so: without it
                // the bundle would simply never load, with nothing explaining why.
                // The STARTING bundle additionally refuses the boot further down,
                // in loadBundleConfig (#B181(b)).
                console.warn('[CONFIG]['+ app +']['+ env +'] no `'+ env +'` block in the project env.json — skipping this bundle for this environment');
            }

        }//EO for.


        console.debug('[ '+ self.startingApp +' ][ '+ env +' ] Env configuration loaded');

        // TRUE means that all apps sharing the same process will merge into one.
        if (!isStandalone) self.Host.standaloneMode = isStandalone;

        console.debug('Is server running as a standalone instance ? ' + isStandalone);

        callback(false, newContent)
    }

    /**
     * Tests whether a JSON config file exists at `executionPath/<file>.json`.
     *
     * @inner
     * @private
     * @param {string} file - Relative file name without the `.json` extension
     * @returns {boolean} `true` if the file can be `require()`d, `false` otherwise
     */
    var isFileInProject = function(file) {
        try {
            var usrConf = require(self.executionPath +'/'+ file +'.json');
            return true
        } catch(err) {
            console.warn('CONF:HOST:WARN:1', err.stack||err.message);
            return false
        }
    }

    /**
     * Returns the list of registered bundles sharing the same server port.
     *
     * @memberof module:gina/core/config
     * @returns {string[]} Bundle names sharing the current port
     */
    this.getBundles = function() {
        //Registered apps only.
        return self.bundles
    }

    /**
     * Returns all registered bundles for the project.
     *
     * @memberof module:gina/core/config
     * @returns {string[]} All bundle names
     */
    this.getAllBundles = function() {
        //Registered apps only.
        return self.allBundles
    }

    /**
     * Returns all registered environment names for the project.
     *
     * @memberof module:gina/core/config
     * @returns {string[]} All environment names
     */
    this.getAllEnvs = function() {
        //Registered apps only.
        return self.allEnvs
    }

    /**
     * Returns all registered scope names for the project.
     *
     * @memberof module:gina/core/config
     * @returns {string[]} All scope names
     */
    this.getAllScopes = function() {
        //Registered apps only.
        return self.allScopes
    }

    /**
     * Finds the base routing rule that a derived (parameterised) rule was
     * generated from, by matching action, bundle, and suffix pattern.
     *
     * @memberof module:gina/core/config
     * @param {string} rule - Derived rule name to look up
     * @param {object} routing - Full routing map
     * @returns {string|undefined} The original base rule name, or undefined if not found
     */
    this.getOriginalRule = function(rule, routing) {

        var currentRouting  = routing[rule];

        for (let f in routing) {
            if (
                routing[f].param.action == currentRouting.param.action
                && routing[f].bundle == currentRouting.bundle
                && f != rule
                && new RegExp(f+"$").test(rule)
            ) {
                return f
            }
        }
        return undefined
    }


    /**
     * Recursively freezes `obj` and all of its nested plain-object properties
     * using `Object.freeze`. Returns the frozen object.
     *
     * @inner
     * @private
     * @param {object} obj - Object to freeze
     * @returns {object} The deeply frozen object
     */
    var deepFreeze = function (obj) {

        // On récupère les noms des propriétés définies sur obj
        var propNames = Object.getOwnPropertyNames(obj);

        // On gèle les propriétés avant de geler l'objet
        for(let name of propNames){
            let value = obj[name];
            obj[name] = value && typeof value === "object" ?
            deepFreeze(value) : value;
        }

        // On gèle l'objet initial
        return Object.freeze(obj);
    }

    /**
     * Recursively walks a config object along a dotted-key path (`arr`) and
     * merges `content` into the leaf node. Converts kebab-case keys to
     * camelCase before traversal.
     *
     * @inner
     * @private
     * @param {object} root - Top-level config object (used for error context)
     * @param {string[]} arr - Exploded path segments (e.g. `['server','options']`)
     * @param {object} obj - Current node being traversed
     * @param {number} len - Total path depth (`arr.length`)
     * @param {number} i - Current depth index
     * @param {*} content - Value to merge at the leaf
     * @param {string} [pathname] - Accumulated dotted path string (for logging)
     */
    var parseFileConf = function(root, arr, obj, len, i, content, pathname) {


        key = arr[i];
        if (/\-/.test(key)) {
            key = key.replace(/-([a-z])/g, function(g) { return g[1].toUpperCase(); })
        }

        if ( i == 0 && Array.isArray(content)) {
            var _key = '';
            for (let _i = 0; _i < len; _i++) {
                _key += arr[_i]
                if (_i < len-1)
                    _key += '.';
            }
            pathname = _key;
        }

        if (i == len - 1) { // end
            if ( typeof(global._jsonConfig) == 'undefined' ) {
                global._jsonConfig = {}
            }
            if ( typeof(global._jsonConfig[pathname]) == 'undefined' ) {
                global._jsonConfig[pathname] = {}
            }
            // getConfig('app.key') should equal getConfig('app').key
            if (root.hasOwnProperty(pathname)) {
                //
                if (!obj.hasOwnProperty(key)) {
                    //root[pathname] = content;
                    content = deepFreeze(content);
                    //global._jsonConfig[pathname] = content;
                    //Object.freeze(global._jsonConfig[pathname]);
                    root.__defineGetter__(pathname, function(){ return content });
                } else {
                    //root[pathname] = merge(content, root[pathname]);
                    var _content = merge(content, root[pathname]);
                    _content = deepFreeze(_content);
                    //global._jsonConfig[pathname] = _content;
                    //Object.freeze(global._jsonConfig[pathname]);
                    root.__defineGetter__(pathname, function(){ return _content });
                }
                //obj[key] =  root[pathname]
                obj.__defineGetter__(key, function() {
                    return root[pathname]
                    //return global._jsonConfig[pathname]
                });
                deepFreeze(obj[key]);
            } else {
                // getConfig('app').key
                if (!obj.hasOwnProperty(key)) {
                    obj[key] = content;
                } else { // overiding exiting
                    obj[key] = merge(content, obj[key]);
                }
            }
            return root
        }

        if (typeof (obj[key]) == 'undefined') {

            obj[key] = (Array.isArray(content)) ? [] : {};
            ++i;

            return parseFileConf(root, arr, obj[key], len, i, content, pathname);
        }


        for (let k in obj) {
            if (k == key) {
                ++i;
                return parseFileConf(root, arr, obj[key], len, i, content, pathname);
            }
        }
    }

    /**
     * Replaces `{bundle@project[/env]}` placeholders in a hostname string
     * with the resolved scheme+host+port (or pre-computed `hostname`) of the
     * referenced bundle.
     *
     * @inner
     * @private
     * @param {string} name - Hostname string potentially containing placeholders
     * @returns {string} Hostname with all placeholders substituted
     */
    var originHostReplacement = function(name) {
        var matched = name.match(/\{\s*(.*)\s*\}/g);
        if (!matched || !Array.isArray(matched) || Array.isArray(matched) && matched.length == 0 ) {
            return name
        }
        var env     = self.envConf.env;
        var scope   = self.envConf.scope;

        for (let i=0, len=matched.length; i<len; ++i) {
            let oldHost = matched[i];
            let newHost = matched[i].replace(/\{|\}|\s+/g, '');
            newHost = newHost.split(/\@/);
            let bundle      = newHost[0]
                , project   = newHost[1]
                , arr       = null
                , hostname  = null
                , scheme    = null
            ;
            if ( /\//.test(newHost[1]) ) {
                arr     = newHost[1].split(/\//);
                project = arr[0];
                env     = (arr[1]) ? arr[1] : env;
            }
            scheme  = self.envConf[bundle][env].server.scheme;
            hostname  = ( !self.envConf[bundle][env].hostname ) ? self.envConf[bundle][env].server.scheme + '://' + self.envConf[bundle][env].host + ':' + self.envConf[bundle][env].server.port : self.envConf[bundle][env].hostname;
            name    = name.replace(oldHost, hostname);
        }
        matched = null;
        env = null;
        scope = null;

        return name;
    }

    /**
     * Loads the full configuration for a single bundle at index `b` from the
     * `bundles` array. Handles routing, models, forms, views, plugins, and
     * host/origin resolution. Recursively calls itself for the next bundle.
     * Calls `callback(err, files, collectedRules)` when all bundles are done.
     *
     * @inner
     * @private
     * @param {string[]} bundles - Ordered list of bundle names to process
     * @param {number} b - Current bundle index
     * @param {function} callback - `function(err, files, collectedRules)`
     * @param {boolean} [reload=false] - When true, bypasses require cache (cacheless mode)
     * @param {object} [collectedRules] - Accumulated routing rules across all bundles
     */
    var loadBundleConfig = function(bundles, b, callback, reload, collectedRules) {

        // current bundle
        var bundle = null;
        if ( typeof(bundles[b]) == 'undefined' ) {
            bundle = self.startingApp
        } else {
            bundle = bundles[b]
        }

        // environment
        var isCacheless     = self.isCacheless()
            , isStandalone  = self.Host.isStandalone()
            , env           = process.env.NODE_ENV || self.env || self.Env.get() // env
            , scope         = process.env.NODE_SCOPE || self.scope || self.Scope.get() // scope
            , conf          = self.envConf // env conf
        ;
        console.debug('[CONFIG][loadBundleConfig] Loading `'+ bundle +'/'+ env +':'+ scope +'` configuration, please wait ...');


        // #B181(b) — the bundle list is built inside the env.json template-merge
        // loop, so an env.json that is empty, ABSENT (userConf stays false), or
        // that declares only bundles missing from manifest.json yields an EMPTY
        // list; `bundles[b]` is then undefined and `bundle` falls back to
        // startingApp above — a bundle `envConf` was never populated for. The
        // setServerCoreConf call below would deref `envConf[bundle][env]` and
        // die as an uncaughtException naming neither env.json nor the bundle.
        // Refuse here instead, matching the #B132 routing.json refusal further
        // down this same function (callback(err) leads to process.exit(1)), so
        // an external supervisor retries while a release tree settles. This
        // predicate can only be true in a configuration that ALREADY crashed,
        // so it cannot refuse a boot that works today.
        if ( !conf[bundle] || !conf[bundle][env] ) {
            var _envBlockMsg = '[ ' + bundle + ' ][ ' + env + ' ] no configuration block for this bundle/env in '
                + self.executionPath + '/env.json ('
                + ( self.userConf ? 'the file declares no `'+ bundle +'.'+ env +'` block' : 'file NOT FOUND' )
                + ') — every bundle must be declared there for the env it starts in; refusing to start';
            console.error(_envBlockMsg);
            // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
            try { fs.writeSync(2, _envBlockMsg + '\n'); } catch (_e) { /* best-effort */ }
            return callback(new Error(_envBlockMsg));
        }

        self.setServerCoreConf(bundle, env, scope, conf.core);

        // bundle paths, ports, protocols
        var appPath         = ''
            , appPort       = null
            , masterPort    = null
            , portsReverse  = getContext('gina').portsReverse
            , exists        = false
            , protocol      = null
            , scheme        = null
        ;


        conf[bundle][env].projectName   = getContext('projectName');
        conf[bundle][env].allBundles    = bundles;
        conf[bundle][env].isCacheless   = isCacheless;
        conf[bundle][env].isStandalone  = isStandalone;
        conf[bundle][env].executionPath = getContext('paths').root;

        // By default
        appPath = _(conf[bundle][env].bundlesPath + '/' + bundle);

        // var appPathObj = new _(conf[bundle][env].releases +'/'+ bundle +'/'+ scope +'/'+ env +'/'+ conf[bundle][env].projectVersion, true);
        // if (!appPathObj.existsSync() || self.isCacheless() ) {
        //     //getting src path instead
        //     appPath = _(conf[bundle][env].sources + '/' + bundle);
        //     conf[bundle][env].bundlesPath = conf[bundle][env].sources;
        // }

        // if ( self.task == 'run' && !self.isCacheless() ) {
        //     appPath = _(conf[bundle][env].bundlesPath + '/' + bundle)
        // } else {
        //     appPath = _(conf[bundle][env].sources + '/' + bundle);
        //     conf[bundle][env].bundlesPath = conf[bundle][env].sources;
        // }


        // bundle web root
        var wroot                   = ( !conf[bundle][env].server.webroot || conf[bundle][env].server.webroot == '' ) ? '/' : conf[bundle][env].server.webroot
            // default `webrootAutoredirect` is true
            , webrootAutoredirect   = conf[bundle][env].server.webrootAutoredirect
            , localWroot            = null
            , localHasWebRoot       = null
        ;
        // formating wroot to have /mywebroot/
        wroot = ( !/^\//.test(wroot) ) ? '/' + wroot : wroot;
        wroot = ( !/\/$/.test(wroot) ) ? wroot + '/' : wroot;
        if (wroot == '/' || wroot == '' ) {
            // disable webrootAutoredirect
            webrootAutoredirect = conf[bundle][env].server.webrootAutoredirect = false
        }
        // standalone setup
        if ( isStandalone && bundle != self.startingApp && wroot == '/') {
            wroot += bundle + '/';
        }
        conf[bundle][env].server.webroot = wroot;
        var hasWebRoot = (wroot.length >1) ? true : false;

        // bundle routing
        if ( !collectedRules || typeof(collectedRules) == 'undefined' ) {
            collectedRules = {}
        }
        var standaloneRouting   = {}
            , originalRules     = []
            , oRuleCount        = 0
            , routing           = {}
            , reverseRouting    = {}
            , allowPreflight
        ;


        var tmp                     = ''
            , err                   = false
            // template file
            , file                  = null
            , filename              = null
            // files to be ignored while parsing config dir
            , defaultConfigFiles    = (conf[bundle][env].files.join(".json,") + '.json').split(',')
        ;


        var fName       = null, fNameWithNoExt = null;
        var files       = { "routing": {} }, filesList = {};
        var main        = '';
        var name        = null;

        var fileContent         = null
            , allEnvs           = self.getAllEnvs()
        ;

        // getting bundle config files
        var configFiles             = null
            , e                     = null
            , sharedConfigPathObj   = new _(conf[bundle][env].sharedPath + '/config', true)
            , sharedconfigPath      = null
            , sharedConfigFiles     = []
        ;
        // reverted: async readdir (#P33) breaks synchronous Config init contract
        try {
            configFiles = fs.readdirSync(_(appPath + '/config', true));
        } catch (configReadErr) {
            // #B542 — name it. This abort ends the SHARED config load for every
            // bundle in the project, and the bare `callback(err)` it replaces sent
            // up a raw ENOENT whose only clue was a path — which, when it came from
            // loadWithTemplate's src fallback, was a path no operator had ever
            // written down. `bundle`, `env` and `appPath` are all in scope here, so
            // "which bundle?" costs nothing to answer. Same shape as the #B132
            // routing.json refusal below, with #B181(b)'s stderr flush.
            e = '[ ' + bundle + ' ][ ' + env + ' ] config directory not readable at '
                + appPath + '/config — ' + (configReadErr.message || configReadErr)
                + '; refusing to start';
            console.error(e);
            // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
            try { fs.writeSync(2, e + '\n'); } catch (_e) { /* best-effort */ }
            return callback(new Error(e));
        }

        if ( sharedConfigPathObj.existsSync() ) {
            sharedconfigPath = sharedConfigPathObj.toString();
            // reverted: async readdir (#P33) breaks synchronous Config init contract
            try {
                sharedConfigFiles = fs.readdirSync(sharedconfigPath);
            } catch (sharedReadErr) {
                // #B542 — same treatment as the bundle config/ refusal above. The
                // path reached existsSync() one line earlier, so a failure here is a
                // permissions or race condition, not a typo — say which bundle's load
                // it killed and which directory it was.
                e = '[ ' + bundle + ' ][ ' + env + ' ] shared config directory not readable at '
                    + sharedconfigPath + ' — ' + (sharedReadErr.message || sharedReadErr)
                    + '; refusing to start';
                console.error(e);
                // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                try { fs.writeSync(2, e + '\n'); } catch (_e) { /* best-effort */ }
                return callback(new Error(e));
            }
            for (let i=0, len = sharedConfigFiles.length; i<len; i++) {
                let file = sharedConfigFiles[i];

                if (
                    /^\./.test(file)
                    || /\s+copy$/i.test(file)
                ) {
                    sharedConfigFiles.splice(i,1);
                    i --;
                    len--;
                    continue;
                }
                // sharedConfigFiles[i] = _(sharedconfigPath +'/'+ file, true);
                // completing `configFiles` when file is listed in `sharedConfigFiles` but not in `configFiles`
                if ( configFiles.indexOf(file) < 0 ) {
                    configFiles.push(file);
                }
            }
        }
        sharedConfigPathObj = null;

        var c       = 0
            , cLen  = configFiles.length
            // #B132 — set inside the loop when an iteration resolves a REAL
            // routing config file (bundle or shared; the env-versioned variant
            // rides its base file's iteration); enforced right after the loop.
            , routingConfigSeen = false
        ;
        for (; c < cLen; ++c) {
            let jsonFile = null;
            // #D45-overlay — the `<name>.<env>.json` content, STASHED here and folded in
            // LAST (after the base file below) with lib/merge's `override` flag, so the
            // environment overlay WINS on every key both files declare. It used to be
            // merged in FIRST, target-wins, so the base file silently beat its own
            // overlay on conflicting keys (env-only keys were added, overrides were
            // dropped) since this loop's first cut in 2022 — while every reference page
            // promised the opposite. Arrays: an env array REPLACES the base array
            // (override semantics), it is not unioned into it.
            let envJsonFile = null;

            fName = configFiles[c];
            fNameWithNoExt  = fName.replace(/.json/, '');

            // do we need it ?
            // if (conf[bundle][env].files.indexOf(fNameWithNoExt) < 0) {
            //     conf[bundle][env].files.push(fNameWithNoExt)
            // }

            // e.g: if env == `dev` and we have app.prod.json, we should skip it
            let skipIt = false;
            let foundEnvVersion = false;
            for (let e = 0, eLen = allEnvs.length; e < eLen; e++) {
                // *.dev.json or *.global.json
                let re = new RegExp('\.('+ allEnvs[e] +'|global)\.json$');
                if (
                    re.test(fName)
                    // 2023-07-28 - Fixed this by commenting the rest of the test to avoid routing.global.json to be included in list
                    //&& allEnvs[e] != env
                ) {
                    // we should skip it
                    skipIt = true;
                    break;
                }
            }
            if (skipIt) continue;

            if ( /^settings\./.test(fName) ) {
                // already defined before by `loadWithTemplate()`
                continue;
            }

            if (/^\./.test(fName) || new RegExp('\.'+ env +'\.json$').test(fName) || !/\.json$/.test(fName)  )
                continue;

            // e.g: if env == `dev` and we have app.dev.json
            if ( new RegExp('\.'+ env +'\.json$').test(fName)  ) {
                foundEnvVersion = true;
            }
            //name            = fName.replace(/\.json$/, '');
            // we just want the main name .. not the extended description fullname
            name            = fName.replace(/\..*/g, '');
            let section     = fNameWithNoExt
                            .replace(/^\w+\./g, '')
                            .replace(new RegExp('\.'+ env +'\.json$'), '');
            if (section == fNameWithNoExt) {
                section = '';
            }

            if (/\-/.test(name)) {
                name = name.replace(/-([a-z])/g, function(g) { return g[1].toUpperCase(); })
            }

            filesList[name] = fName;
            // handle registered config files
            // Loading dev version
            main = fName;
            tmp = fName.replace(/.json/, '.' + env + '.json'); // dev

            files[name] = ( typeof(files[name]) != 'undefined' ) ? files[name] : {};
            fileContent = files[name];
            let filenameObj = new _(appPath + '/config/' + tmp, true);
            filename    = filenameObj.toString();
            exists      = filenameObj.existsSync();

            // In case the config is not found in the bundle, but exists in shared config
            let sharedFilesIndex = sharedConfigFiles.indexOf(tmp);
            if (!exists && sharedFilesIndex > -1) {
                filenameObj = new _( sharedconfigPath +'/'+ tmp, true);
                filename    = filenameObj.toString();
                exists      = filenameObj.existsSync();
                // remove entry from `sharedConfigFiles` list
                sharedConfigFiles.splice(sharedFilesIndex,1);
            }
            filenameObj = null;
            // loading dev if exists
            if ( self.isCacheless() ) {
                if (exists) {
                    delete require.cache[require.resolve(_(filename, true))];
                }
            }

            try {

                if (!exists) {
                    jsonFile = null;
                } else {
                    jsonFile    = requireJSON(_(filename, true));
                    // #D45-overlay — not merged here any more (see the fold after the base file)
                    envJsonFile = jsonFile;
                }

            } catch (_err) {
                if (exists) {
                    return callback(new Error('[ ' + filename + ' ] is malformed !!'))
                }
                fileContent = undefined
            }
            // loading main
            filenameObj = new _(appPath + '/config/' + main, true);
            filename    = filenameObj.toString();
            exists      = filenameObj.existsSync();

            // In case the config is not found in the bundle, but exists in shared config
            sharedFilesIndex = sharedConfigFiles.indexOf(main);
            if (!exists && sharedFilesIndex > -1) {
                filenameObj = new _( sharedconfigPath +'/'+ main, true);
                filename    = filenameObj.toString();
                exists      = filenameObj.existsSync();
                // remove entry from `sharedConfigFiles` list
                // sharedConfigFiles.splice(sharedFilesIndex,1);
            }
            filenameObj = null;


            //Can't do anything without.
            try {
                if (isCacheless && exists) {
                    delete require.cache[require.resolve(_(filename, true))];
                }

                if (!exists) {
                    // #B132 rider — `app` was a ReferenceError here (the loop's
                    // bundle-name variable is `bundle`), so this readdir-race
                    // warn could never actually fire: it crashed instead.
                    console.warn('[ ' + bundle + ' ] [ ' + env + ' ]' + new Error('[ ' + filename + ' ] not found'));
                } else {
                    jsonFile = requireJSON(_(filename, true));
                }

                // sharedFilesIndex = sharedConfigFiles.indexOf(main);
                if ( sharedFilesIndex > -1) {
                    let sharedMain = requireJSON(_( sharedconfigPath +'/'+ main, true));
                    jsonFile = merge(sharedMain, jsonFile, true);
                    sharedMain = null;
                    sharedConfigFiles.splice(sharedFilesIndex, 1);
                }
                sharedFilesIndex = null;

                if (Array.isArray(jsonFile) && !Array.isArray(fileContent) && !Object.keys(fileContent).length) {
                    fileContent = []
                }
                //fileContent = merge(fileContent, jsonFile);
                // Fixed priority to env version and/or extended.description if found
                fileContent = merge(jsonFile, fileContent);

                // #D45-overlay — now the environment version, and it wins (override).
                if ( envJsonFile ) {
                    if (Array.isArray(envJsonFile) && !Array.isArray(fileContent) && !Object.keys(fileContent).length) {
                        fileContent = []
                    }
                    fileContent = merge(fileContent, envJsonFile, true);
                }


            } catch (_err) {

                if (exists) {
                    e = '[ ' + filename + ' ] is malformed !!\n\r' + (_err.stack || _err.message);
                    console.error(e);
                    return callback(new Error(e))
                }

                fileContent = undefined
            }

            if (section != '' ) {
                if (/\-/.test(section)) {
                    section = section.replace(/-([a-z])/g, function(g) { return g[1].toUpperCase(); })
                }
                mergeConfig(files[name], section, fileContent );
            } else {
                files[name] = merge(files[name], fileContent);
            }

            // #B132 — `exists` here reflects the MAIN config file (bundle dir or
            // the shared-config fallback); a readdir↔existsSync race lands false
            // and correctly routes to the post-loop refusal (supervisor retry).
            if ( name == 'routing' && exists ) {
                routingConfigSeen = true;
            }

        } // EO for (var c = 0, cLen = configFiles.length; c < cLen; ++c)

        // #B132 — fail fast on a missing/unreadable routing config. Hydration is
        // readdir-driven: a config/routing.json absent at boot readdir time is
        // never iterated, so the bundle's table would silently hold only the
        // framework-synthetic routes and every app route 404s (or a sibling
        // bundle's cross-bundle route lookup throws) hours later with no
        // boot-time signal. A declared bundle without a readable routing config
        // is a broken deployment (deploy still in progress?) — refuse to start,
        // matching the malformed-JSON path above (callback(err) leads to
        // process.exit(1)); the supervisor restart then retries until the
        // release tree settles.
        if (!routingConfigSeen) {
            e = '[ ' + bundle + ' ][ ' + env + ' ] config/routing.json not found — a declared bundle without a readable routing config is a broken deployment (deploy still in progress?); refusing to start';
            console.error(e);
            return callback(new Error(e));
        }
        conf[bundle][env] = merge(files, conf[bundle][env]);

        // building file list
        conf[bundle][env].configFiles = filesList;

        var hasViews = (typeof(files['templates']) != 'undefined' && typeof(files['templates']['_common']) != 'undefined') ? true : false;

        // templates.json pre-process (runs once per bundle, BEFORE the routing<->template GET
        // auto-vivify and the _common / per-section merge loops below, so every downstream
        // consumer sees fully-expanded single-section keys).
        if ( typeof(files['templates']) != 'undefined' && files['templates'] !== null ) {

            // gina-io/gina#10 — optional `_common.config` block: flatten it back into `_common`
            // so the existing _common read sites keep working unchanged. Direct `_common.*` keys
            // win over `_common.config.*` (merge keeps the first argument on a key collision).
            if ( typeof(files['templates']._common) != 'undefined'
                 && typeof(files['templates']._common.config) != 'undefined' ) {
                files['templates']._common = merge(files['templates']._common, files['templates']._common.config);
                delete files['templates']._common.config;
            }

            // gina-io/gina#8 — comma-separated section keys (e.g. `"a, b"`): replicate the block
            // under each named section, MERGING into any section that already exists so a section's
            // own keys win over the shared block. Route names never contain commas, so the split is
            // unambiguous; the original comma key is removed. Collect first, then mutate, to avoid
            // changing the object mid for-in.
            let _commaKeys = [];
            for (let _k in files['templates']) {
                if ( _k.indexOf(',') > -1 ) _commaKeys.push(_k);
            }
            for (let _i = 0, _iLen = _commaKeys.length; _i < _iLen; ++_i) {
                let _key      = _commaKeys[_i];
                let _block    = files['templates'][_key];
                let _sections = _key.split(/\s*,\s*/);
                for (let _s = 0, _sLen = _sections.length; _s < _sLen; ++_s) {
                    let _section = _sections[_s].trim();
                    if ( !_section ) continue;
                    files['templates'][_section] = ( typeof(files['templates'][_section]) != 'undefined' )
                        ? merge(files['templates'][_section], JSON.clone(_block))
                        : JSON.clone(_block);
                }
                delete files['templates'][_key];
            }
        }

        // e.g.: 404 rendering for JSON APIs by checking `env.template`: JSON response can be forced even if the bundle has views
        if ( hasViews && typeof(self.userConf[bundle][env].template) != 'undefined' && self.userConf[bundle][env].template == false) {
            conf[bundle][env].template = false
        } else if (hasViews) {
            conf[bundle][env].template = true;
        }

        // routing.global.json
        let globalMiddlewares = [];
        let globalMiddlewaresPathObj = new _(appPath + '/config/routing.global.json', true);
        if ( globalMiddlewaresPathObj.existsSync() ) {
            globalMiddlewares = requireJSON(globalMiddlewaresPathObj.toUnixStyle()).middleware;
        }
        sharedFilesIndex = sharedConfigFiles.indexOf('routing.global.json');
        if ( sharedFilesIndex > -1) {
            let sharedGlobalMiddlewaresPathObj = new _(sharedconfigPath + '/routing.global.json', true);
            let sharedGlobalMiddlewares = null;
            try {
                sharedGlobalMiddlewares = requireJSON(sharedGlobalMiddlewaresPathObj.toUnixStyle());
                globalMiddlewares = merge(globalMiddlewares, sharedGlobalMiddlewares.middleware);
                sharedConfigFiles.splice(sharedFilesIndex, 1);
                sharedGlobalMiddlewaresPathObj = null;
                sharedGlobalMiddlewares = null;
            } catch (_err) {

                if ( sharedGlobalMiddlewaresPathObj.existsSync() ) {
                    e = '[ ' + sharedGlobalMiddlewaresPathObj.toUnixStyle() + ' ] is malformed !!\n\r' + (_err.stack || _err.message);
                    console.error(e);
                    return callback(new Error(e))
                }
            }
        }
        sharedFilesIndex = null;


        name = 'routing';
        routing = files[name];
        var r       = null
            , rLen  = null
            , urls  = null
        ;

        // Setting app param
        // bundle status
        routing['bundle-status'] = {
            url: '/_status',
            method: 'GET',
            param: {
                control: 'getBundleStatus',
                // #COMPLY10 — the framework-injected routes carry no authorization keys,
                // so `auth.requireAuthByDefault` would gate every one of them and a
                // bundle would lock itself out by flipping one settings key. Marking
                // them public preserves today's behaviour when a bundle opts into the
                // mode; a bundle that WANTS one of them gated declares its own route at
                // the same url. This is a monitoring surface, so it stays reachable.
                public: true
            },
            scopes: [ ''+ scope ]
        };

        // custom error page
        routing['custom-error-page'] = {
            // url will be modified on error
            url: '/custom-error',
            method: 'GET',
            middleware: [],
            middlewareIgnored: [],
            param: {
                control: 'renderCustomError',
                // default data : will be fed on error
                error: {},
                // #COMPLY10 — the error RENDERER. Gating it would mean an error is
                // rendered through a route that itself denies, so a bundle under
                // deny-by-default could not render its own error pages. Exempt
                // unconditionally.
                public: true
            },
            scopes: [ ''+ scope ]
        };

        // creating default rule for auto redirect: / => /webroot
        if (
            hasWebRoot
            && wroot != '/'
            && typeof(routing['webroot@'+ bundle]) == 'undefined'
        ) {
            routing['webroot@'+ bundle] = {
                method: 'GET, POST, PUT, DELETE, HEAD',
                // by default
                url:  wroot.substring(0, wroot.length-1),
                middleware: [],
                param: {
                    control: "redirect",
                    ignoreWebRoot: true,
                    path: wroot,
                    code: 302,
                    // #B352 — this route's `path` is a CONSTANT (the configured webroot),
                    // so without this flag the redirect discards the caller's query: a
                    // bare-webroot hit (`/app?t=…`) landed on `/app/` with the parameter
                    // gone, and the application saw an unexplained missing value rather
                    // than a bad link. A path-normalisation redirect must be transparent
                    // to request state, hence opted in here rather than left to consumers.
                    // Note `webrootAutoredirect: false` does NOT avoid this — that flag
                    // only drops the extra site-root (`/`) match added below; the
                    // bare-webroot match comes from this route's base `url` and remains.
                    'keep-params': true,
                    // #COMPLY10 — with `webrootAutoredirect` this route's url becomes
                    // `'/,'+ …`, i.e. it also matches the SITE ROOT, across
                    // GET/POST/PUT/DELETE/HEAD. Gating it would make `/` itself deny,
                    // so deny-by-default would take the app's entry point offline. A
                    // redirect-control route does run the gate, so this is not theoretical.
                    public: true
                },
                scopes: [ ''+ scope ],
                bundle: bundle,
                host: conf[bundle][env].host,
                hostname: conf[bundle][env].server.scheme +'://'+ conf[bundle][env].host +':'+ conf[bundle][env].port[conf[bundle][env].server.protocol][conf[bundle][env].server.scheme],
                webroot: wroot
            };
            // default hostname
            if ( /^true$/i.test(webrootAutoredirect) ) {
                routing['webroot@'+ bundle].url = '/,'+ wroot.substring(0, wroot.length-1);
            }
        }

        // upload routes
        if (
            typeof(conf[bundle][env].upload) != 'undefined'
            && typeof(conf[bundle][env].upload.groups) != 'undefined'
            && conf[bundle][env].upload.groups.count() > 0
        ) {
            if ( typeof(routing['upload-to-tmp-xml@'+ bundle]) == 'undefined' ) {
                routing['upload-to-tmp-xml'] = {
                    "_comment": "Will store file to the project tmp dir",
                    "url": "/upload",
                    "method": "POST",
                    "param": {
                        "control": "uploadToTmp",
                        "title": "Upload file",
                        // #COMPLY10 — preserves today's behaviour under the mode. A
                        // deny-by-default bundle that wants uploads authenticated
                        // declares its own POST route at this url.
                        "public": true
                    },
                    "scopes": [ ""+ scope ]
                }
            }

            if ( typeof(routing['upload-delete-from-tmp-xml@'+ bundle]) == 'undefined' ) {
                routing['upload-delete-from-tmp-xml'] = {
                    "_comment": "Will remove file from the project tmp dir",
                    "url": "/upload/delete",
                    "method": "POST",
                    "param": {
                        "control": "deleteFromTmp",
                        "title": "Delete uploaded file",
                        // #COMPLY10 — see `upload-to-tmp-xml` above.
                        "public": true
                    },
                    "scopes": [ ""+ scope ]
                }
            }
        }


        for (let rule in routing) {

            // skip non-object entries (e.g. $schema annotations in routing.json)
            if (typeof(routing[rule]) != 'object' || routing[rule] === null) continue;

            // checking requirements syntax
            if ( typeof(routing[rule].requirements) != 'undefined' && routing[rule].requirements.count() > 0 ) {
                for ( let r in routing[rule].requirements) {
                    if (
                        !/^\//.test(routing[rule].requirements[r])
                        && !/^validator\:\:/.test(routing[rule].requirements[r])
                    ) {
                        let ruleName = ( !/\@/.test(rule) ) ? rule +'@'+ bundle : rule;
                        err = new Error('['+ruleName+'] Bad routing syntax for `'+r+'` in requirements : must start with `/` or `validator::`');
                        var _routeMsg = (err.stack||err.message);
                        console.emerg(_routeMsg);
                        // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                        try { fs.writeSync(2, _routeMsg + '\n'); } catch (_e) { /* best-effort */ }
                        process.exit(1);
                    }
                }
            }


            if (rule == 'webroot@'+ bundle) continue;

            localWroot  = wroot; // by default

            if ( typeof(routing[rule].bundle) != 'undefined' && routing[rule].bundle != bundle ) {
                localWroot  = conf[routing[rule].bundle][env].server.webroot;//conf[bundle][env].server.webroot
                // formating localWroot to have /mywebroot/
                localWroot  = ( !/^\//.test(localWroot) ) ? '/' + localWroot : localWroot;
                localWroot  = ( !/\/$/.test(localWroot) ) ? localWroot + '/' : localWroot;

                // standalone setup
                if ( isStandalone && bundle != self.startingApp && localWroot == '/') {
                    localWroot += bundle + '/';
                }

                conf[routing[rule].bundle][env].server.webroot = localWroot
            } else {
                routing[rule].bundle =  bundle;
            }
            localHasWebRoot = (localWroot.length >1) ? true : false;


            // #B1133 — a route with no `param` block (or `"param": null`) reached the default-hostname test below, which
            // reads `param.control`, and stopped the boot with an uncaughtException « TypeError: Cannot read properties of
            // undefined (reading 'control') » naming neither the route nor the block. `param.control` is required (the
            // routing guide's Route fields): name the route and stop, as a bad requirement does above. Only that shape is
            // refused: a route with a `hostname` never reached the read and still boots, and so does a `param` without
            // `control`, which the router answers per request.
            if (
                ( typeof(routing[rule].param) == 'undefined' || routing[rule].param === null )
                && !routing[rule].hostname
            ) {
                let paramRuleName = ( !/\@/.test(rule) ) ? rule +'@'+ bundle : rule;
                let paramErr = new Error('['+ paramRuleName +'] Bad routing syntax: the route has no `param` block; `param.control` is required');
                var _paramMsg = (paramErr.stack||paramErr.message);
                console.emerg(_paramMsg);
                // Guarantee the reason survives process.exit() on an async pipe (e.g. bin/gina-container).
                try { fs.writeSync(2, _paramMsg + '\n'); } catch (_e) { /* best-effort */ }
                process.exit(1);
            }

            // default hostname
            if (
                typeof(routing[rule].hostname) == 'undefined'
                    && !/^redirect$/.test(routing[rule].param.control)
                ||
                !routing[rule].hostname
                    && !/^redirect$/.test(routing[rule].param.control)
            ) {
                routing[rule].host      = conf[routing[rule].bundle][env].host
                routing[rule].hostname  = conf[routing[rule].bundle][env].server.scheme +'://'+ routing[rule].host +':'+ conf[routing[rule].bundle][env].port[conf[routing[rule].bundle][env].server.protocol][conf[routing[rule].bundle][env].server.scheme];
                // if ( /^true$/i.test( getContext('isProxyHost') ) ) {
                //     routing[rule].host = process.gina.PROXY_HOST
                //     routing[rule].hostname = process.gina.PROXY_HOSTNAME
                // }
                // default webroot
                routing[rule].webroot   = localWroot;
            }

            // default scope
            if ( typeof(routing[rule].scopes) == 'undefined' || !routing[rule].scopes )
                routing[rule].scopes = [ ""+ scope ];

            // default method
            if ( typeof(routing[rule].method) == 'undefined' || !routing[rule].method )
                routing[rule].method = 'GET';

            if ( /\,/.test(routing[rule].method) )
                routing[rule].method = routing[rule].method.replace(/\s+/g, '');

            // default middleware
            if ( typeof(routing[rule].middleware) == 'undefined' || !routing[rule].middleware )
                routing[rule].middleware = [];

            if (
                globalMiddlewares
                && Array.isArray(globalMiddlewares)
                && globalMiddlewares.length > 0
            ) {
                if ( typeof(routing[rule].middleware) == 'undefined' ) {
                    routing[rule].middleware = [];
                }
                routing[rule].middleware = merge(globalMiddlewares.slice(), routing[rule].middleware);
            }

            // default url
            if ( typeof(routing[rule].url) == 'undefined' || !routing[rule].url )
                routing[rule].url = '/'+ rule;

            try {
                if ( /\,/.test(routing[rule].url) )
                    routing[rule].url = routing[rule].url.replace(/\s+/g, '');

            } catch (err) {
                throw new Error('[ ROUTING ] Error found in your route description: \nbundle: `'+ routing[rule].bundle +'`\nroute: `'+ rule +'`\nurl: `'+ routing[rule].url +'`.\nPlease check your routing configuration: `'+ routing[rule].bundle +'/config/'+ name+'.json` or `'+ routing[rule].bundle +'/config/'+ name+'.'+ env +'.json`');
            }

            // link route & template if hasViews - inly for GET methods
            if ( hasViews && /get/i.test(routing[rule].method) && typeof(files['templates'][rule.toLowerCase()]) == 'undefined' ) {
                files['templates'][rule.toLowerCase()] = {}
            }

            routing[rule.toLowerCase() +'@'+ bundle] = routing[rule];
            delete routing[rule];

            // default file name
            file        = rule.toLowerCase();
            rule        = rule.toLowerCase() +'@'+ bundle;


            routing[rule].bundle = (routing[rule].bundle) ? routing[rule].bundle : bundle; // for reverse lookup
            // route file
            if (!routing[rule].param) continue;
            //routing[rule].param.file = ( typeof(routing[rule].param) != 'undefined' && typeof(routing[rule].param.file) != 'undefined' ) ? routing[rule].param.file: file; // get template file
            if (
                typeof(routing[rule].param) != 'undefined'
                && typeof(routing[rule].param.file) != 'undefined'
                && /delete/i.test(routing[rule].method )
            ) {
                console.warn('`DELETE` method result should not be rendered into a file');
            } else if (
                typeof(routing[rule].param) != 'undefined'
                && typeof(routing[rule].param.file) == 'undefined'
                /**&& !/delete/i.test(routing[rule].method)*/
            ) {
                routing[rule].param.file = file
            }

            // by default, method is inherited from the request.method
            // #B1137 — `param.path` is left as written here. This block meant to prefix it with the webroot, but its
            // conditional bound to the whole sum (`localWroot + (test) ? a : b` reads `(localWroot + test) ? a : b`,
            // always truthy), so under a non-root webroot the path only lost its first character: a redirect route's
            // `/general` sent the relative Location `general`, `general` sent `eneral` and `/` an empty one. It also ran
            // for every route, so a page route's template path and a raw-host `forward` route's upstream path lost
            // their first character too. redirect() now adds the webroot when a redirect uses `param.path`
            // (controller.js, #B1137); every other reader gets the path as written, as under the webroot `/`.
            // was: if (
            // was:     localHasWebRoot
            // was:         && typeof(routing[rule].param.path) != 'undefined'
            // was:         && typeof(routing[rule].param.ignoreWebRoot) == 'undefined'
            // was:     ||
            // was:     localHasWebRoot
            // was:         && typeof(routing[rule].param.path) != 'undefined'
            // was:         && !routing[rule].param.ignoreWebRoot
            // was: ) {
            // was:     routing[rule].param.path = localWroot + ( /^\//.test(routing[rule].param.path) ) ? routing[rule].param.path.substring(1) : routing[rule].param.path
            // was: }



            // ignoreWebRoot test to rewrite url webroot
            if ( typeof(routing[rule].param.ignoreWebRoot) == 'undefined' || !routing[rule].param.ignoreWebRoot ) {
                //routing[rule].url = (routing[rule].url.length > 1) ? localWroot + routing[rule].url : routing[rule].url;
                if ( /\,/.test(routing[rule].url) ) {
                    urls = routing[rule].url.split(/\,/g);
                    r = 0; rLen = urls.length;
                    for (; r < rLen; ++r) {
                        urls[r] = ( localHasWebRoot && urls[r].length > 1) ? localWroot + urls[r].substring(1) : ((localHasWebRoot && urls[r].length == 1) ? localWroot : urls[r]);
                    }
                    routing[rule].url = urls.join(',');
                } else {
                    routing[rule].url = ( localHasWebRoot && routing[rule].url.length > 1) ? localWroot + routing[rule].url.substring(1) : ((localHasWebRoot && routing[rule].url.length == 1) ? localWroot : routing[rule].url);
                }
            }
        }

        // #B360 — a regex requirement is tested as a partial (search) match when a request is
        // matched, so `/[0-9]+/` accepts `123abc`. One warning per bundle lists the regex
        // requirements not anchored at both ends. Only the bundle this process runs (or every
        // bundle of a standalone process) is judged, as for `settings.log.redact` below, so a
        // bundle is not warned about its siblings. The routing table is read, never rewritten.
        var _requirementsApply = ( bundle === self.startingApp ) || ( self.Host && typeof(self.Host.isStandalone) == 'function' && self.Host.isStandalone() === true );
        if ( _requirementsApply ) {
            var _unanchored = requirementsAnchor.findUnanchoredRequirements(routing);
            if ( _unanchored.length > 0 ) {
                console.warn( requirementsAnchor.formatUnanchoredWarning(bundle, _unanchored) );
            }
        }

        self.setRouting(bundle, env, scope, routing);
        // reverse routing
        for (let rule in routing) {

            if ( /\,/.test(routing[rule].url) ) {
                urls = routing[rule].url.split(/\,/g);
                r = 0; rLen = urls.length;
                for (; r < rLen; ++r) {
                    reverseRouting[ urls[r] ] = rule
                }
            } else {
                reverseRouting[ routing[rule].url ] = rule
            }
        }
        self.setReverseRouting(bundle, env, scope, reverseRouting);

        // #B1124 — a URL binding under a `param` key gina reads as configuration (`"section": ":section"`)
        // hands gina the placeholder text, not the URL value: `req.routing.param` keeps it for every key
        // the matcher does not fill. One warning per bundle lists such bindings, on the bundles the #B360
        // warning above judges; it runs after setRouting so that the #B360 block keeps its single warning.
        // The routing table is read, never rewritten.
        if ( _requirementsApply ) {
            var _configKeyBindings = paramBindings.findConfigKeyBindings(routing);
            if ( _configKeyBindings.length > 0 ) {
                console.warn( paramBindings.formatConfigKeyBindingWarning(bundle, _configKeyBindings) );
            }
        }

        // #B1143 — a placeholder's name is its letters, digits and underscores: the router reads
        // `/:lang-code/home` as the placeholder `:lang` (on DELETE too since #B1149). One warning per bundle
        // lists each URL segment that holds a placeholder followed by another character, on the
        // bundles the #B360 warning judges. The routing table is read, never rewritten.
        if ( _requirementsApply ) {
            var _truncatedPlaceholders = paramBindings.findTruncatedPlaceholders(routing);
            if ( _truncatedPlaceholders.length > 0 ) {
                console.warn( paramBindings.formatTruncatedPlaceholderWarning(bundle, _truncatedPlaceholders) );
            }
        }

        // #B646 — the router neither compares nor removes text written before a placeholder in its
        // URL segment (`/articles/page:number`): the placeholder takes the whole segment. One warning
        // per bundle lists each URL segment that holds text before a placeholder its rule binds, on the
        // bundles the #B360 warning judges. The routing table is read, never rewritten.
        if ( _requirementsApply ) {
            var _prefixedPlaceholders = paramBindings.findPrefixedPlaceholders(routing);
            if ( _prefixedPlaceholders.length > 0 ) {
                console.warn( paramBindings.formatPrefixedPlaceholderWarning(bundle, _prefixedPlaceholders) );
            }
        }

        // #B692 — a URL segment holding two or more placeholders (`/range/:from-:to`) never matches
        // a value: a request matches it only by carrying its text as written. One warning per bundle
        // lists such segments, on the bundles the #B360 warning judges. The routing table is read,
        // never rewritten.
        if ( _requirementsApply ) {
            var _multiPlaceholders = paramBindings.findMultiPlaceholderSegments(routing);
            if ( _multiPlaceholders.length > 0 ) {
                console.warn( paramBindings.formatMultiPlaceholderWarning(bundle, _multiPlaceholders) );
            }
        }

        if (!conf[bundle][env].executionPath) {
            conf[bundle][env].executionPath = self.executionPath
        }

        //Constants to be exposed in configuration files.
        var reps = {
            "gina"              : getPath('gina').root,
            "frameworkDir"      : getEnvVar('GINA_FRAMEWORK_DIR'),
            // "scope"             : conf[bundle][env].server.scope,
            "scope"             : scope,
            "env"               : env,
            "host"              : conf[bundle][env].host,
            "bundle"            : bundle,
            // "server.engine"     : conf[bundle][env].engine,
            // "server.protocol"   : conf[bundle][env].protocol,
            // "server.scheme"     : conf[bundle][env].scheme,
            "project"           : getPath('project'),
            "root"              : conf[bundle][env].executionPath,
            "executionPath"     : conf[bundle][env].executionPath,
            "source"            : conf[bundle][env].sources,
            "projectPath"       : conf[bundle][env].projectPath,
            "bundlesPath"       : conf[bundle][env].bundlesPath,
            "mountPath"         : conf[bundle][env].mountPath,
            "bundlePath"        : conf[bundle][env].bundlePath,
            "templatesPath"     : conf[bundle][env].templatesPath,
            "publicPath"        : conf[bundle][env].publicPath,
            "modelsPath"        : conf[bundle][env].modelsPath,
            "libPath"           : conf[bundle][env].libPath,
            "handlersPath"      : conf[bundle][env].handlersPath,
            "sharedPath"        : conf[bundle][env].sharedPath,
            "logsPath"          : conf[bundle][env].logsPath,
            "tmpPath"           : conf[bundle][env].tmpPath,
            "cachePath"         : conf[bundle][env].cachePath,
            "version"           : getContext('gina').version,
        };

        for (let _contant in process.gina) {
            reps[_contant] = process.gina[_contant];
        }

        var corePath = getPath('gina').core;
        var settingsPath = _(corePath +'/template/conf/settings.json', true);
        var staticsPathObj  = new _(corePath +'/template/conf/statics.json', true);
        var staticsPath     = staticsPathObj.toString();
        var viewsPath = _(corePath +'/template/conf/templates.json', true);

        var defaultViews = requireJSON(viewsPath);
        if (hasViews && typeof(files['templates']._common) != 'undefined') {
            reps['templates']   = files['templates']._common.templates || defaultViews._common.templates;
            reps['html']        = files['templates']._common.html || defaultViews._common.html;
            reps['theme']       = files['templates']._common.theme || defaultViews._common.theme;
        }

        var ports = conf[bundle][env].port;
        for (let p in ports) {
            reps[p+'Port'] = ports[p]
        }

        var localEnvPathObj = new _(conf[bundle][env].executionPath + '/env.local.json', true);
        var localEnvPath    = localEnvPathObj.toString();
        if ( self.isCacheless() && localEnvPathObj.existsSync() ) {
            conf[bundle][env] = merge(conf[bundle][env], requireJSON(localEnvPath), true);
        }
        localEnvPath    = null;
        localEnvPathObj = null;
        var envKeys = conf[bundle][env];
        for (let k in envKeys) {
            if ( typeof(envKeys[k]) != 'object' && typeof(envKeys[k]) != 'array' ) {
                reps[k] = envKeys[k]
            }
        }


        try {

            // we only need to retrieve the tmpFiles (files[settings])
            files['settings'] = JSON.clone(conf[bundle][env].tmpSettingFileContent) || {};
            // Drop the key by REBUILDING the object, not by deleting it (phase-2 per-request
            // trims, slice C2): a delete of a non-last property — like the keyed stores of
            // merge(files, conf[bundle][env]) above — leaves the object in V8 dictionary mode,
            // and the router copies it on every routed request (~20 µs slow, ~0.2 µs fast).
            // The rebuild (object rest: the own enumerable keys, the same values by reference)
            // follows the last structural change and precedes secrets.resolve(), which keys
            // its resolved-paths WeakMap by this object; `files` is the same object until
            // `files = whisper(...)`, so both names are re-pointed.
            var { tmpSettingFileContent: _tmpSettingFileContent, ..._envRest } = conf[bundle][env];
            files = conf[bundle][env] = _envRest;

            if ( files['settings'].count() == 0 ) {
                files['settings'] = requireJSON(settingsPath)
            } else {
                var defaultSettings = requireJSON(settingsPath);
                files['settings'] = merge(JSON.clone(files['settings']), defaultSettings)
                // files['settings'] = merge(files['settings'], defaultSettings)
            }
            // Expose files['settings'] directly on conf so that getConfig() (no-arg) callers
            // can access it as conf.settings — mirrors how conf.security is set via merge(files, conf)
            // at the top of loadBundleConfig. Previously implicit through an older conf merge path.
            // NOTE (#B257): this binding is PRE-substitution; it is re-pointed at the resolved
            // copy after the `whisper()` pass further down — see the re-bind next to
            // `conf[bundle][env].content = files`.
            conf[bundle][env].settings = files['settings'];

            if ( staticsPathObj.existsSync() ) {
                delete require.cache[require.resolve(staticsPath)];
            }


            if (hasViews && typeof(files['statics']) == 'undefined') {
                files['statics'] = requireJSON(staticsPath)
            } else if ( typeof(files['statics']) != 'undefined' ) {
                var defaultAliases = requireJSON(staticsPath);
                // files['statics'] = merge(defaultAliases, files['statics'], true)
                files['statics'] = merge(files['statics'], defaultAliases);
            }


            // public resources ref
            if ( typeof(conf[bundle][env].publicResources) == 'undefined') {
                conf[bundle][env].publicResources = []
            }
            // static resources
            if ( typeof(conf[bundle][env].staticResources) == 'undefined') {
                conf[bundle][env].staticResources = []
            }

            // templates root directories
            var d               = 0
                , dirsOrFiles   = null
                , pCount        = 0
                , sCount        = 0
                , publicPathObj = (conf[bundle][env].publicPath) ? new _(conf[bundle][env].publicPath, true) : null
                , publicPath    = (publicPathObj) ? publicPathObj.toString() : null
            ;
            if (
                publicPath
                && publicPathObj
                && publicPathObj.existsSync()
            ) {
                var publicResources = []
                    , lStat         = null
                ;

                d = 0;
                // reverted: async readdir (#P33) breaks synchronous Config init contract
                try {
                    dirsOrFiles = fs.readdirSync(publicPath);
                } catch (publicReadErr) {
                    return callback(publicReadErr);
                }
                // ignoring html (template files) directory
                //dirsOrFiles.splice(dirsOrFiles.indexOf(new _(reps.html, true).toArray().last()), 1);

                // making statics allowed directories
                while ( d < dirsOrFiles.length) {
                    if ( /^\./.test(dirsOrFiles[d]) ) {
                        ++d;
                        continue;
                    }
                    lStat = fs.lstatSync(_(publicPath +'/'+ dirsOrFiles[d], true));
                    if ( lStat.isDirectory() ) {
                        // regular path
                        publicResources[pCount] = '/'+ dirsOrFiles[d] +'/';
                        ++pCount;
                        if ( conf[bundle][env].server.webroot == "/" ) {
                            ++d;
                            continue;
                        }
                        // handle resources from public with webroot in url
                        publicResources[pCount] = conf[bundle][env].server.webroot + dirsOrFiles[d] +'/';
                        ++pCount
                    } else if ( lStat.isFile() ) {
                        // regular path
                        publicResources[pCount] = '/'+ dirsOrFiles[d];
                        ++pCount;
                        if ( conf[bundle][env].server.webroot == "/" ) {
                            ++d;
                            continue;
                        }
                        // handle resources from public with webroot in url
                        publicResources[pCount] = conf[bundle][env].server.webroot + dirsOrFiles[d];
                        ++pCount
                    }
                    ++d
                }
                d           = null;
                dirsOrFiles = null;

                if (hasWebRoot) {
                    var staticToPublicPath = null;
                    for (let p in files['statics']) {
                        staticToPublicPath =  wroot + p.replace( new RegExp('^'+ wroot), '/');

                        if ( !/\./.test(staticToPublicPath.substring(staticToPublicPath.lastIndexOf('/') )) && !/\/$/.test(staticToPublicPath) )
                            staticToPublicPath += '/';

                        if ( publicResources.indexOf(staticToPublicPath) < 0 )
                            publicResources.push( staticToPublicPath )
                    }
                    staticToPublicPath = null;
                }

                conf[bundle][env].publicResources = publicResources;
            } else if (hasViews) {
                console.warn('['+bundle+'] No public dir to scan...')
            }
            publicPathObj   = null;
            publicPath      = null;


            if (hasViews && typeof(files['templates']) == 'undefined') {
                files['templates'] = JSON.clone(defaultViews)
            }


            if ( typeof(files['templates']) != 'undefined' ) {

                var css     = {
                        name    : '',
                        media   : 'all',
                        rel     : 'stylesheet',
                        type    : 'text/css',
                        url     : '',
                        isCommon : false,
                        // when set to true, allows the framework to load it before gina.min.css
                        isExternalPlugin : false
                    },
                    js      = {
                        name    : '',
                        type    : 'text/javascript',
                        url     : '',
                        isCommon : false,
                        // when set to true, allows the framework to load it before gina.min.js
                        isExternalPlugin : false
                    }
                ;

                var excluded            = {}
                    , excludedType      = null
                    , excludedStr       = null
                    , excludedUrl       = null
                    , currentCollection = null
                    , noneDefaultJs     = null
                    , noneDefaultCss    = null
                    , reWebroot         = new RegExp('^'+conf[bundle][env].server.webroot)
                ;
                var t           = null
                    , tLen      = null
                    , tTmp      = null
                    , url       = null
                    , route     = null
                ;

                // formating _common def for javascripts & stylesheets
                for (let section in files['templates']) {
                    if (!/^_common$/.test(section) ) continue;

                    // inheriting from defaultViews - gina _common
                    files['templates'][section] = merge.setKeyComparison('name')(files['templates'][section], defaultViews[section]);
                    // updating javascripts & css order
                    noneDefaultJs   = (files['templates'][section].javascripts) ? JSON.clone(files['templates'][section].javascripts) : [];
                    noneDefaultCss  = (files['templates'][section].stylesheets) ? JSON.clone(files['templates'][section].stylesheets) : [];

                    if ( Array.isArray(noneDefaultJs) && noneDefaultJs.length > 0 /**&& typeof(noneDefaultJs[0].url) == 'undefined'*/ ) {
                        tTmp    = JSON.clone(noneDefaultJs);
                        t       = 0;
                        tLen    = tTmp.length;
                        noneDefaultJs = [];
                        for (; t < tLen; ++t) {
                            noneDefaultJs[t]            = JSON.clone(js);
                            url                         = tTmp[t];
                            if ( typeof(url) == 'string') {
                                noneDefaultJs[t].url    = url;
                                noneDefaultJs[t].name   = url.substring(url.lastIndexOf('/')+1, url.lastIndexOf('.')).replace(/\W+/g, '-');
                                noneDefaultJs[t].isCommon  = ( /^_common$/.test(section) ) ? true : false;
                            } else {
                                noneDefaultJs[t] = merge(url, noneDefaultJs[t]);
                            }
                        }
                    }

                    if ( Array.isArray(noneDefaultCss) && noneDefaultCss.length > 0 /**&& typeof(noneDefaultCss[0].url) == 'undefined'*/ ) {
                        tTmp    = JSON.clone(noneDefaultCss);
                        t       = 0;
                        tLen    = tTmp.length;
                        noneDefaultCss = [];
                        for (; t < tLen; ++t) {
                            noneDefaultCss[t]           = JSON.clone(css);
                            noneDefaultCss[t].route     = section +'@'+ bundle;
                            url                         = tTmp[t];
                            if ( typeof(url) == 'string') {
                                noneDefaultCss[t].url       = url;
                                noneDefaultCss[t].name      = url.substring(url.lastIndexOf('/')+1, url.lastIndexOf('.')).replace(/\W+/g, '-');
                            } else {
                                noneDefaultCss[t] = merge(url, noneDefaultCss[t]);
                            }
                        }
                    }

                    files['templates'][section].javascripts = JSON.clone(noneDefaultJs);
                    files['templates'][section].stylesheets = JSON.clone(noneDefaultCss);
                }
                // process other sections
                for (let section in files['templates']) {
                    // skip _common section
                    if (/^_common$/.test(section) ) continue;

                    // updating javascripts & css order
                    noneDefaultJs   = (files['templates'][section].javascripts) ? JSON.clone(files['templates'][section].javascripts) : [];
                    noneDefaultCss  = (files['templates'][section].stylesheets) ? JSON.clone(files['templates'][section].stylesheets) : [];

                    if ( Array.isArray(noneDefaultJs) && noneDefaultJs.length > 0 /**&& typeof(noneDefaultJs[0].url) == 'undefined'*/ ) {
                        tTmp    = JSON.clone(noneDefaultJs);
                        t       = 0;
                        tLen    = tTmp.length;
                        noneDefaultJs = [];
                        for (; t < tLen; ++t) {
                            noneDefaultJs[t]        = JSON.clone(js);
                            url                     = tTmp[t];
                            noneDefaultJs[t].route  = section +'@'+ bundle;
                            if ( typeof(url) == 'string') {
                                noneDefaultJs[t].url    = url;
                                noneDefaultJs[t].name   = url.substring(url.lastIndexOf('/')+1, url.lastIndexOf('.')).replace(/\W+/g, '-');
                                noneDefaultJs[t].isCommon  = ( /^_common$/.test(section) ) ? true : false;
                            } else {
                                noneDefaultJs[t] = merge(url, noneDefaultJs[t]);
                            }
                        }
                    }

                    if ( Array.isArray(noneDefaultCss) && noneDefaultCss.length > 0 /**&& typeof(noneDefaultCss[0].url) == 'undefined'*/ ) {
                        tTmp    = JSON.clone(noneDefaultCss);
                        t       = 0;
                        tLen    = tTmp.length;
                        noneDefaultCss = [];
                        for (; t < tLen; ++t) {
                            noneDefaultCss[t]           = JSON.clone(css);
                            url                         = tTmp[t];
                            noneDefaultCss[t].route     = section +'@'+ bundle;
                            let re = new RegExp('\{\s*(.*)\s*\}', 'g');
                            if ( typeof(url) == 'string') {
                                noneDefaultCss[t].url       = url.replace(re, originHostReplacement);
                                noneDefaultCss[t].name      = url.substring(url.lastIndexOf('/')+1, url.lastIndexOf('.')).replace(/\W+/g, '-');
                                noneDefaultCss[t].isCommon  = ( /^_common$/.test(section) ) ? true : false;
                            } else {
                                // url replacements
                                for (let prop in url) {
                                    if ( prop != 'url' || prop == 'url' && !url[prop] ) {
                                        continue;
                                    }
                                    // replacing url.url bundle@project -> <scheme>://<domain>:<port>/<webroot>
                                    url[prop] = url[prop].replace(re, originHostReplacement);
                                }
                                noneDefaultCss[t] = merge(url, noneDefaultCss[t]);
                            }
                            // .replace(/\s+/g, '').replace(/([a-z0-9_-]+\@[a-z0-9_-]+|[a-z0-9_-]+\@[a-z0-9_-]+\/[a-z0-9_-]+\@[a-z0-9_-]+)/ig, originHostReplacement)
                        }
                    }



                    if (!files['templates'][section].javascriptsExcluded) {
                        // merging with common javascript def
                        // noneDefaultJs = merge.setKeyComparison('url')(files['templates']._common.javascripts, noneDefaultJs, true);
                        // Fixed on 2023-07-15 - after mergeArray() fix.
                        noneDefaultJs = merge.setKeyComparison('url')(noneDefaultJs, files['templates']._common.javascripts);
                    }
                    // adding gina def
                    if ( !files['templates'][section].javascriptsExcluded || files['templates'][section].javascriptsExcluded != '**' ) {
                        noneDefaultJs   = merge.setKeyComparison('url')(defaultViews._common.javascripts, noneDefaultJs);
                    }


                    if (!files['templates'][section].stylesheetsExcluded) {
                        // merging with common stylesheets def
                        // noneDefaultCss = merge.setKeyComparison('url')(files['templates']._common.stylesheets, noneDefaultCss, true);
                        // Fixed on 2023-07-15 - after mergeArray() fix.
                        noneDefaultCss = merge.setKeyComparison('url')(noneDefaultCss, files['templates']._common.stylesheets);
                    }
                    // adding gina def
                    if ( !files['templates'][section].stylesheetsExcluded || files['templates'][section].stylesheetsExcluded != '**' ) {
                        noneDefaultCss  = merge.setKeyComparison('url')(defaultViews._common.stylesheets, noneDefaultCss);
                    }


                    // force js rechecking on `name` & `url`
                    t = 0;
                    tLen = noneDefaultJs.length;

                    for (; t < tLen; ++t) {

                        if (!noneDefaultJs[t].url) continue;

                        url = noneDefaultJs[t].url;
                        if ( typeof(noneDefaultJs[t].name) == 'undefined' || noneDefaultJs[t].name == '' ) {
                            noneDefaultJs[t].name = url.substring(url.lastIndexOf('/')+1, url.lastIndexOf('.')).replace(/\W+/g, '-');
                        }

                        noneDefaultJs[t].type  = ( typeof(noneDefaultJs[t].type) != 'undefined' ) ? noneDefaultJs[t].type : js.type;
                        noneDefaultJs[t].isCommon  = ( typeof(noneDefaultJs[t].isCommon) != 'undefined' ) ? noneDefaultJs[t].isCommon : ( ( /^_common$/.test(section) ) ? true : false );
                        noneDefaultJs[t].route  = ( typeof(noneDefaultJs[t].route) != 'undefined' ) ? noneDefaultJs[t].route : null;

                    }
                    // force css rechecking on `name` & `url`
                    t = 0;
                    tLen = noneDefaultCss.length;
                    for (; t < tLen; ++t) {
                        if (!noneDefaultCss[t].url) continue;

                        url = noneDefaultCss[t].url;
                        if ( typeof(noneDefaultCss[t].name) == 'undefined' || noneDefaultCss[t].name == '' ) {
                            noneDefaultCss[t].name = url.substring(url.lastIndexOf('/')+1, url.lastIndexOf('.')).replace(/\W+/g, '-');
                        }


                        noneDefaultCss[t].rel       = ( typeof(noneDefaultCss[t].rel) != 'undefined' ) ? noneDefaultCss[t].rel : css.rel;
                        noneDefaultCss[t].type      = ( typeof(noneDefaultCss[t].type) != 'undefined' ) ? noneDefaultCss[t].type : css.type;
                        noneDefaultCss[t].isCommon  = ( typeof(noneDefaultCss[t].isCommon) != 'undefined' ) ? noneDefaultCss[t].isCommon : ( ( /^_common$/.test(section) ) ? true : false );
                        noneDefaultCss[t].route     = ( typeof(noneDefaultCss[t].route) != 'undefined' ) ? noneDefaultCss[t].route : null;
                    }


                    files['templates'][section].javascripts = noneDefaultJs;
                    files['templates'][section].stylesheets = noneDefaultCss;


                    excludedType = [];
                    for (let ref in files['templates'][section]) {
                        if ( /^(javascriptsExcluded|stylesheetsExcluded)$/.test(ref) ) {
                            excludedType.push(ref);
                        }
                    }
                    // merging other common properties
                    for (let ref in files['templates']._common) {
                        if ( /^(javascripts|stylesheets)$/.test(ref) ) {
                            continue;
                        }

                        if ( typeof(files['templates'][section][ref]) == 'undefined' ) {
                            files['templates'][section][ref] = files['templates']._common[ref];
                        } else if ( typeof(files['templates'][section][ref]) == 'boolean' ) {
                            // #B772 — a page's own boolean is kept as it is: lib/merge returns
                            // `true` for merge(false, true), so a page that set a `_common`
                            // switch to `false` (assetVersioningEnabled, preloadHintsEnabled...)
                            // used to get `true` back
                        } else {
                            files['templates'][section][ref] = merge(files['templates'][section][ref], files['templates']._common[ref]);
                        }
                    }

                    // removes common definitions from the common definitions of the current section
                    r = 0;
                    rLen = excludedType.length;
                    if (rLen > 0) {
                        for (; r < rLen; ++r) {
                            //excludedStr = excludedType[r] +'Excluded';
                            excludedStr = excludedType[r];
                            if ( typeof(files['templates'][section][excludedStr]) != 'undefined' ) {

                                let allFilesCollection = new Collection(files['templates'][section][excludedStr.replace(/Excluded$/, '')]);
                                let currentCollectionRaw = allFilesCollection.toRaw();
                                // must be `url` list
                                excluded = ( /string/.test( typeof(files['templates'][section][excludedStr]) ) && !/^(\*|\*\*|all)$/i.test(files['templates'][section][excludedStr]) ) ? files['templates'][section][excludedStr].split(/(\,|\;)/g) : files['templates'][section][excludedStr];
                                if (!Array.isArray(excluded) && !/^(\*|\*\*|all)$/i.test(files['templates'][section][excludedStr])) {
                                    // '/path/to.file' -> ['/path/to.file']
                                    excluded = [excluded];
                                }

                                if (/^(\*|\*\*|all)$/i.test(files['templates'][section][excludedStr])) {
                                    //currentCollection = allFilesCollection.notIn({ name: 'gina'}, 'name').toRaw();
                                    currentCollection = new Collection(allFilesCollection.toRaw());

                                    excluded = [];
                                    for (let e = 0, eLen = currentCollectionRaw.length; e < eLen; e++) {
                                        if (currentCollectionRaw[e].name == 'gina' ) continue;
                                        excluded.push(currentCollectionRaw[e].url);
                                    }
                                } else {
                                    // must be `url` list
                                    currentCollection = new Collection(excluded);
                                }



                                t = 0; tLen = excluded.length;
                                for (; t < tLen; ++t) {
                                    excludedUrl = excluded[t].trim();
                                    for (let e = 0, eLen = currentCollectionRaw.length; e < eLen; e++) {
                                        if (currentCollectionRaw[e].url != excludedUrl[t]) continue;
                                        currentCollection = currentCollection.delete({ 'url': excludedUrl }, 'url');
                                    }
                                }
                                files['templates'][section][excludedStr.replace(/Excluded$/, '')] = currentCollection.toRaw();
                            }
                        }
                    }

                } // EO for section

            }

        } catch (err) {
            console.error(err.stack||err.message||err);
            callback(err);
            return;
        }




        if ( typeof(files['statics']) != 'undefined' ) {
            pCount = conf[bundle][env].publicResources.length || 0;
            sCount = conf[bundle][env].staticResources.length || 0;

            for (let i in files['statics']) {
                if (!/^\//.test(i) ) {
                    files['statics'][ '/'+ i ] = files['statics'][i];
                    delete files['statics'][i];
                    i = '/'+ i
                }

                if ( !/\.(.*)$/.test(i) && !/\/$/.test(i) ) {
                    files['statics'][ i + '/' ] = files['statics'][i];
                    delete files['statics'][i];
                    i += '/'
                }

                // adding to public resources
                if ( conf[bundle][env].publicResources.indexOf(i) < 0 ) {
                    conf[bundle][env].publicResources[pCount] = i;
                    ++pCount;
                }

                // adding to static resources
                if ( conf[bundle][env].staticResources.indexOf(i) < 0 ) {
                    conf[bundle][env].staticResources[sCount] = i;
                    ++sCount;
                }

            }

            // Sort by descending length so more-specific paths are matched before the
            // catch-all root `/` entry in server.js handleStatics prefix-regex loop.
            conf[bundle][env].staticResources.sort(function(a, b) { return b.length - a.length; });
        }

        files = whisper(reps, files);

        if (hasViews) {
            // loading forms rules
            if (typeof(files['templates']._common.forms) != 'undefined') {
                try {
                    files['forms'] = loadForms(files['templates']._common.forms);
                } catch (err) {
                    return callback(err);
                }
            }

            // get error pages
            if (typeof(files['templates']._common.html) != 'undefined') {
                var htmlErrorsFromPath = function(htmlErrorsPath) {
                    var htmlErrorsObj = new _(htmlErrorsPath);
                    if ( htmlErrorsObj.existsSync() ) {
                        var errorFiles = fs.readdirSync( htmlErrorsObj.toUnixStyle() );
                        for (let f = 0, fLen = errorFiles.length; f < fLen; f++) {
                            let errorFilename = _(htmlErrorsPath +'/'+errorFiles[f], true);
                            if (
                                /^\./.test(errorFiles[f])
                                ||
                                fs.statSync(errorFilename).isDirectory()
                            ) {
                                continue;
                            }

                            let eCode = errorFiles[f].replace(/\.(.*)$/, '');
                            if ( typeof(files['templates']._common.errorFiles) == 'undefined' ) {
                                files['templates']._common.errorFiles = {};
                            }
                            if ( typeof(files['templates']._common.errorFiles[eCode]) == 'undefined' ) {
                                files['templates']._common.errorFiles[eCode] = errorFilename;
                            }
                        }
                        errorFiles = null;
                    }
                    htmlErrorsObj = null;
                    htmlErrorsPath = null;
                };
                // first, look into bundles
                htmlErrorsFromPath(files['templates']._common.html+ '/errors');
                // Then, look into shared without overriding existing
                htmlErrorsFromPath(conf[bundle][env].sharedPath + '/errors');
            }
        }

        // plugin loader (frontend framework)
        if ( hasViews && typeof(files['templates']._common.pluginLoader) != 'undefined' ) {
            var loaderSrcPath = null, scriptTag = null;
            loaderSrcPath = files['templates']._common.pluginLoader.replace(/(\{src\:|\}$)/g, '');
            try {
                // will get a buffer
                if (isCacheless) {
                    delete require.cache[require.resolve(_(loaderSrcPath, true))]
                }
                // Attention - ginaLoader cannot be deferred !
                scriptTag = '\n\t\t<script type="text/javascript">'
                scriptTag = scriptTag
                    + '\n\t\t<!--'
                    + '\n\t\t' + fs.readFileSync( _(loaderSrcPath, true)).toString()
                    + '\n\t\t//-->'
                    + '\n\t\t</script>';

                files['templates']._common.ginaLoader = scriptTag;

            } catch (err) {
                callback(err)
            }
        }

        conf[bundle][env].content   = files;
        if ( typeof(conf[bundle][env].content) == 'undefined') {
            conf[bundle][env].content = {}
        }

        // #B900 — a connectors.json entry with no `connector` field whose key names a
        // built-in connector type takes that type (`"sqlite": { … }` is a SQLite entry):
        // the convention `connector:add` writes, `connector:list` shows and the schema
        // states. Before 0.7.5 the model layer read only `connector`, so such an entry
        // stopped the boot with « No connector found ». Every runtime reader of the
        // field (the model layer, the job / storage / kv / render-cache / audit / session
        // store dispatchers, the rate-limit, idempotency and maintenance redis checks)
        // reads this object, so it is filled here once, on the first load and on
        // refresh(); a set `connector` always wins.
        var keyTyped = lib.connectorConfig.applyKeyTypes(
            conf[bundle][env].content.connectors,
            lib.connectorRegistry.getDriverTypes().concat(['ai'])
        );
        if (keyTyped.length) {
            console.debug(
                '[CONFIG][loadBundleConfig] `' + bundle + '`: connector type taken from the key for connectors.json `'
                + keyTyped.join('`, `') + '`'
            );
        }

        // #B257 — re-point the `.settings` alias at the POST-substitution copy.
        // `whisper()` above returns a NEW object instead of mutating in place: a plain
        // object's constructor stringifies to '... [native code] ...', so whisper's
        // in-place branch is skipped and it falls through to stringify → replace →
        // JSON.parse. The binding made before that pass therefore keeps the ORIGINAL
        // object, in which every token this pass is the first to know stays literal —
        // ${bundlePath}, ${libPath}, ${publicPath}, ${handlersPath}, ${mountPath},
        // ${gina}, ${project}, ${root}, ${source}, ${<name>Port}, ${templates}/${html}/
        // ${theme} and the scalar harvest, none of which exist in the earlier pass's
        // dictionary. (Tokens that pass already resolved — ${homedir}, ${scope}, … —
        // were fine; ${secret:…} is fine too, since secrets.resolve() walks in place.)
        // Re-binding here makes getConfig().settings and getConfig().content.settings
        // the same resolved object.
        // Guarded: whisper hands back the raw string when its JSON.parse throws, and
        // overwriting a populated `.settings` with undefined would be a regression.
        if ( typeof(files['settings']) != 'undefined' ) {
            conf[bundle][env].settings = files['settings'];
        }


        conf[bundle][env].bundle    = bundle;
        if (bundle == self.startingApp)
            conf[bundle][env].bundles   = self.getBundles();

        conf[bundle][env].env       = env;
        conf[bundle][env].scope     = scope;

        // this setting is replaced on http requests by the value extracted form the request header
        if (
            typeof(conf[bundle][env].content.settings) != 'undefined'
            && typeof(conf[bundle][env].content.settings.server) != 'undefined'
            && typeof(conf[bundle][env].content.settings.server.protocol) != 'undefined'
            && typeof(conf[bundle][env].content.settings.server.scheme) != 'undefined'
        ) {
            protocol    = conf[bundle][env].server.protocol = conf[bundle][env].content.settings.server.protocol; // from user's bundle/config/settings.json
            scheme      = conf[bundle][env].server.scheme = conf[bundle][env].content.settings.server.scheme; // from user's bundle/config/settings.json

            // getting server port
            conf[bundle][env].server.port = portsReverse[ bundle +'@'+ self.projectName ][env][protocol][scheme];
            appPort = portsReverse[bundle+'@'+self.projectName][env][protocol][scheme];
            conf[bundle][env].port[ protocol ][ scheme ] = appPort;


        } else {
            protocol    = conf[bundle][env].server.protocol;
            scheme      = conf[bundle][env].server.scheme;
        }

        conf[bundle][env].server.supportedRequestMethods = conf[bundle][env].content.settings.server.supportedRequestMethods;
        conf[bundle][env].server.preferedCompressionEncodingOrder = conf[bundle][env].content.settings.server.preferedCompressionEncodingOrder;

        // #B114 — fold the bundle-wide render/output-cache defaults from settings.json's
        // top-level `cache` block into `server.cache`. settings.json documents
        // `cache.type` (memory|fs|redis) / `cache.store` as THE bundle-wide default, but the
        // render delegates + the server read path read `server.cache` (env.json-derived),
        // so without this fold the documented default is inert: a route with `cache` set
        // but no `type` is never cached, and `type:"redis"` silently disables caching.
        // Source-fill (merge override=false): env.json's `server.cache` keys
        // (enable/path/ttl/sliding/maxAge/maxEntries) WIN; settings.json fills only what
        // env.json lacks (type/store), so a per-env env.json `server.cache` override still
        // beats the bundle-wide settings.json default.
        if ( conf[bundle][env].content.settings && conf[bundle][env].content.settings.cache ) {
            if ( typeof(conf[bundle][env].server.cache) == 'undefined' ) {
                conf[bundle][env].server.cache = {};
            }
            conf[bundle][env].server.cache = merge(conf[bundle][env].server.cache, conf[bundle][env].content.settings.cache);
        }

        // #MS5 — fold settings.json's `server.query` block (circuit-breaker policy)
        // into `server.query`, with the same fill semantics as the #B114 cache fold
        // above: env.json's `server.query` keys WIN, settings.json fills what
        // env.json lacks. Without this fold the documented settings surface would
        // be inert — `server.*` is otherwise env.json-derived (see the sibling
        // per-key copies above).
        if ( conf[bundle][env].content.settings && conf[bundle][env].content.settings.server && conf[bundle][env].content.settings.server.query ) {
            if ( typeof(conf[bundle][env].server.query) == 'undefined' ) {
                conf[bundle][env].server.query = {};
            }
            conf[bundle][env].server.query = merge(conf[bundle][env].server.query, conf[bundle][env].content.settings.server.query);
        }

        // #MS6 — fold settings.json's `server.rateLimit` block (identified-caller
        // quota policy) into `server.rateLimit`, with the same fill semantics as
        // the #MS5 query fold above: env.json's `server.rateLimit` keys WIN,
        // settings.json fills what env.json lacks. Without this fold the
        // documented settings surface would be inert — `server.*` is otherwise
        // env.json-derived.
        if ( conf[bundle][env].content.settings && conf[bundle][env].content.settings.server && conf[bundle][env].content.settings.server.rateLimit ) {
            if ( typeof(conf[bundle][env].server.rateLimit) == 'undefined' ) {
                conf[bundle][env].server.rateLimit = {};
            }
            conf[bundle][env].server.rateLimit = merge(conf[bundle][env].server.rateLimit, conf[bundle][env].content.settings.server.rateLimit);
        }

        // #FIN6 — fold settings.json's `server.idempotency` block (Idempotency-Key
        // dedup policy) into `server.idempotency`, same fill semantics as the
        // #MS6 fold above: env.json's keys WIN, settings.json fills what
        // env.json lacks.
        if ( conf[bundle][env].content.settings && conf[bundle][env].content.settings.server && conf[bundle][env].content.settings.server.idempotency ) {
            if ( typeof(conf[bundle][env].server.idempotency) == 'undefined' ) {
                conf[bundle][env].server.idempotency = {};
            }
            conf[bundle][env].server.idempotency = merge(conf[bundle][env].server.idempotency, conf[bundle][env].content.settings.server.idempotency);
        }

        conf[bundle][env].hostname = scheme + '://' + conf[bundle][env].host + ':' + conf[bundle][env].server.port;

        // if ( /^true$/i.test( getContext('isProxyHost') ) ) {
        //     conf[bundle][env].host = process.gina.PROXY_HOST
        //     conf[bundle][env].hostname = process.gina.PROXY_HOSTNAME
        // }
        self.envConf[bundle][env] = conf[bundle][env];

        // ${secret:KEY} placeholder substitution. Walks the merged config
        // for this bundle in place, replacing every string value that
        // matches `^\${secret:KEY\}$` with the value resolved by the
        // selected backend. Runs once per bundle inside the config-load
        // cycle; downstream reads (getConfig, getInstance) see the resolved
        // values. Fail-closed: backend throws on unset/empty values.
        //
        // The backend is the env-only default unless the bundle declares
        // `settings.secrets.file` (files layered UNDER the environment — see
        // lib/secrets/backends/file.js for why that way round) or
        // `settings.secrets.exec` (one operator-declared command whose JSON
        // stdout layers under the environment the same way; its eager,
        // SIGKILL-bounded fetch throws here on timeout/failure, so a wedged
        // fetch is a FAILED boot, never a hung one). The two tiers are
        // mutually exclusive by validation. Selection is its own step so
        // that an invalid `secrets` block reports as a config error rather
        // than as a missing secret.
        var secretsBackend;
        try {
            secretsBackend = secrets.selectBackend(self.envConf[bundle][env]);
        } catch (backendErr) {
            console.debug(
                '[CONFIG][loadBundleConfig] Invalid `settings.secrets` in `'
                + bundle +'/'+ env +':'+ scope +'`: '+ backendErr.message
            );
            return callback(backendErr);
        }
        try {
            secrets.resolve(self.envConf[bundle][env], secretsBackend);
        } catch (secretErr) {
            // #B42 — name the failing secret + config path at debug level so
            // operators can locate it. The user-facing message intentionally
            // omits the key (lib/secrets/backends/env.js); the key rides on the
            // non-enumerable `_ginaSecretKey` and is surfaced here only.
            //
            // #B583 — a MALFORMED whole-value reference carries no key: its
            // message already names the config path (never the offending
            // text), and the text rides the non-enumerable `_ginaSecretRef`,
            // surfaced here at debug level only, by the same policy.
            if (typeof secretErr._ginaSecretRef !== 'undefined') {
                console.debug(
                    '[CONFIG][loadBundleConfig] '+ secretErr.message
                    + ' — reference `'+ secretErr._ginaSecretRef
                    + '` in `'+ bundle +'/'+ env +':'+ scope +'` configuration'
                );
            } else {
                console.debug(
                    '[CONFIG][loadBundleConfig] Secret resolution failed for `'
                    + (secretErr._ginaSecretKey || '<unknown>')
                    + '` in `'+ bundle +'/'+ env +':'+ scope +'` configuration'
                );
            }
            return callback(secretErr);
        }

        // #B433 — log redaction. Install this bundle's `settings.log.redact`
        // block plus the secret values just resolved above into the logger,
        // HERE rather than at server start: this is the earliest point at which
        // the block is merged and resolved, so every later boot line (connector
        // init included) is already covered. Only the bundle this process was
        // started for contributes, unless the bundles share one process
        // (merged mode), in which case every bundle does — the logger unions
        // them. Fail-closed like the secrets seam: a malformed block is a config
        // error that refuses the boot, because a pattern dropped silently is a
        // leak. `getResolvedValues` must read the SAME object `resolve()` walked.
        try {
            var _logBlock    = ( conf[bundle][env].content && conf[bundle][env].content.settings ) ? conf[bundle][env].content.settings.log : undefined;
            var _redactBlock = ( _logBlock && typeof(_logBlock) == 'object' && !Array.isArray(_logBlock) ) ? _logBlock.redact : undefined;
            if ( typeof(_logBlock) != 'undefined' && ( typeof(_logBlock) != 'object' || _logBlock === null || Array.isArray(_logBlock) ) ) {
                throw new Error('`settings.log` must be an object');
            }
            var _redactApplies = ( bundle === self.startingApp ) || ( self.Host && typeof(self.Host.isStandalone) == 'function' && self.Host.isStandalone() === true );
            if ( _redactApplies && typeof(console.setRedaction) == 'function' ) {
                var _redactSummary = console.setRedaction(_redactBlock, {
                    group   : bundle,
                    secrets : secrets.getResolvedValues(self.envConf[bundle][env])
                });
                for (var _rs = 0; _rs < _redactSummary.skippedSecrets.length; _rs++) {
                    console.warn('[CONFIG][loadBundleConfig] log.redact: the secret resolved at `'+ _redactSummary.skippedSecrets[_rs] +'` in `'+ bundle +'/'+ env +'` is shorter than '+ _redactSummary.minSecretLength +' characters and is NOT added to the log redaction set');
                }
            }
        } catch (redactErr) {
            console.debug(
                '[CONFIG][loadBundleConfig] Invalid `settings.log` in `'
                + bundle +'/'+ env +':'+ scope +'`: '+ redactErr.message
            );
            return callback(redactErr);
        }

        // #I18N — eager-load this bundle's message catalogs
        // (bundle/locales/<culture>.json) once per bundle at boot, mirroring the
        // secrets.resolve seam above. Opt-in: a bundle with no locales/ dir is
        // skipped. A malformed/unreadable catalog is warned, never fatal, so it
        // cannot block a bundle that booted fine before i18n activation. Populates
        // process.gina._i18nCatalogs[bundle], read by the per-request culture
        // negotiator (core/server.js) and by t() / the swig + nunjucks `t` filter.
        try {
            var _localesDir = _(appPath + '/locales', true).toString();
            if ( fs.existsSync(_localesDir) ) {
                i18n.loadCatalogs(bundle, _localesDir);
            }
        } catch (i18nErr) {
            console.warn(
                '[CONFIG][loadBundleConfig] i18n catalog load skipped for `'
                + bundle +'/'+ env +'`: '+ i18nErr.message
            );
        }

        // Per-bundle login session cookie lifetimes — `security.json >
        // session.expires` / `session.remember`, derived once here and read by
        // core/router.js at req.login(). `null` when the bundle declares neither,
        // which is the case the router's band short-circuits on, so a bundle that
        // never opted in costs nothing per request.
        //
        // Warned, never fatal — same disposition as the i18n block above and for
        // the same reason: both keys were documented but uninterpreted before this
        // release, so a value already sitting in one was never a statement about
        // this contract. Refusing the boot would turn an upgrade into an outage
        // for a key that did nothing yesterday; an unusable value is reported and
        // the bundle keeps the cookie lifetime it already had.
        try {
            conf[bundle][env].sessionLifetime = sessionLifetime.fromConfig(
                conf[bundle][env].content.security, bundle, env
            );
        } catch (sessionLifetimeErr) {
            conf[bundle][env].sessionLifetime = null;
            console.warn(
                '[CONFIG][loadBundleConfig] login session lifetime skipped for `'
                + bundle +'/'+ env +'`: '+ sessionLifetimeErr.message
            );
        }

        ++b;
        if (b < bundles.length) {
            loadBundleConfig(bundles, b, callback, reload, collectedRules)
        } else {
            callback(err, files, collectedRules)
        }
    }


    /**
     * Recursively reads form definition JSON files from `formsDir` and returns
     * an object with a `rules` map keyed by dotted path.
     *
     * @inner
     * @private
     * @param {string} formsDir - Absolute path to the bundle's forms directory
     * @returns {object} Form rules object `{ rules: { ... } }`
     */
    var loadForms = function(formsDir) {
        var forms           = { rules: {}}
            , isCacheless   = self.isCacheless()
            , root          = ''
        ;

        if ( new _(formsDir, true).existsSync() ) {
            root = ''+formsDir;
            // browsing dir
            var readDir = function (dir, forms, key, previousKey) {
                var files       = fs.readdirSync(dir)
                    , filename  = ''
                    , k         = null
                ;

                for (let i = 0, len = files.length; i < len; ++i) {
                    if ( !/^\./.test(files[i]) ) {
                        filename = _(dir + '/' + files[i], true);

                        if ( fs.statSync(filename).isDirectory() ) {
                            key += dir.replace(root, '') +'/'+ files[i] + '/';
                            k = key.split(/\//g);
                            forms[k[k.length-2]] = {};
                            // special case for user validators/* directories
                            if ( /validators\/(.*)$/i.test(filename) ) {
                                readDir( filename, forms, key, k[k.length-2] );
                            } else {
                                readDir( filename, forms[ k[k.length-2] ], key );
                            }
                        } else {

                            key = files[i].replace('.json', '').replace(/\-/g, '.');
                            try {

                                if (isCacheless) {
                                    delete require.cache[require.resolve(_(filename, true))];
                                }

                                k = key.split(/\//g);
                                //forms[ k[k.length-1] ] = requireJSON(_(filename, true))
                                if ( /\.json$/.test(filename) && !/validators\/(.*)$/i.test(filename) ) {
                                    forms[ k[k.length-1] ] = requireJSON(_(filename, true))
                                } else if (/\main.js$/.test(filename)) { // ignore other files
                                    forms[ previousKey ] = fs.readFileSync(_(filename, true));
                                }

                            } catch(err) {
                                throw new Error('[ ' +filename + ' ] is malformed !!')
                            }
                        }
                    }
                }
            };

            readDir(formsDir, forms, '/')
        }

        return forms
    }

    /**
     * Triggers configuration loading for all registered bundles by calling
     * `loadBundleConfig` starting at index 0.
     *
     * TODO - simplify / optimize
     *
     * @inner
     * @private
     * @param {function} callback - `function(err, files, collectedRules)` forwarded to `loadBundleConfig`
     */
    var loadBundlesConfiguration = function(callback) {
        //var bundles = self.getBundles();
        var bundles = self.getAllBundles();

        loadBundleConfig(bundles, 0, callback)
    }

    /**
     * Returns `true` when running in dev mode (`NODE_ENV_IS_DEV=true`),
     * meaning module require caches should be bypassed on every request.
     *
     * @memberof module:gina/core/config
     * @returns {boolean} `true` if cacheless (dev) mode is active
     */
    this.isCacheless = function() {
        //Also defined in core/gna.
        return (/^true$/i.test(process.env.NODE_ENV_IS_DEV)) ? true : false;
    }
    /**
     * Returns `true` when the active scope is `local` (`NODE_SCOPE_IS_LOCAL=true`).
     *
     * @memberof module:gina/core/config
     * @returns {boolean}
     */
    this.isLocalScope = function() {
        return (/^true$/i.test(process.env.NODE_SCOPE_IS_LOCAL)) ? true : false;
    }
    /**
     * Returns `true` when the active scope is `production` (`NODE_SCOPE_IS_PRODUCTION=true`).
     *
     * @memberof module:gina/core/config
     * @returns {boolean}
     */
    this.isProductionScope = function() {
        return (/^true$/i.test(process.env.NODE_SCOPE_IS_PRODUCTION)) ? true : false;
    }
    /**
     * Reloads all bundle configurations from disk (used in cacheless/dev mode).
     * Calls `loadBundleConfig` over `allBundles` starting at index 0, then
     * invokes `callback` with the refreshed routing rules.
     *
     * @memberof module:gina/core/config
     * @param {string} bundle - Bundle name (reserved; currently not used to filter)
     * @param {function} callback - `function(err, routing)` called on completion
     */
    this.refresh = function(bundle, callback) {
        //Reload conf. who likes repetition ?
        loadBundleConfig(
            self.allBundles,
            0,
            function doneLoadingBundleConfig(err, files, routing) {
                if (!err) {
                    callback(false, routing)
                } else {
                    callback(err)
                }
            }, true)
    }//EO refresh.

    /**
     * Reloads the model files for a bundle/env combination by calling
     * `modelUtil.reloadModels`. Only reloads when the models path exists
     * and the bundle is the currently starting bundle.
     *
     * @memberof module:gina/core/config
     * @param {string} bundle - Bundle name
     * @param {string} env - Environment name
     * @param {function} callback - `function(err)` called on completion
     */
    this.refreshModels = function(bundle, env, callback) {
        var conf            = self.envConf[bundle][env]
            //Reload models.
            , modelsPath    = _(conf.modelsPath, true)
            , modelsPathObj = new _(modelsPath, true)
        ;

        if (
            modelsPathObj.existsSync()
            && self.startingApp == conf.bundle
        ) {
            modelUtil.reloadModels(
                conf,
                function doneReloadingModel(err) {
                    callback(err)
                })
        } else {
            callback(false)
        }
    }

    /**
     * Stores the routing table for a bundle/env/scope combination and merges
     * it into the global `envConf.routing` map.
     *
     * @memberof module:gina/core/config
     * @param {string} bundle - Bundle name
     * @param {string} env - Environment name
     * @param {string} scope - Scope name
     * @param {object} routing - Routing rules object
     */
    this.setRouting = function(bundle, env, scope, routing) {

        if (!self.envConf.routing)
            self.envConf.routing = {};

        if (!self.envConf[bundle][env].content)
            self.envConf[bundle][env].content = {};

        // strip non-object entries (e.g. $schema annotations) before storing —
        // all routing consumers iterate this object and expect only route rule objects
        for (var _k in routing) {
            if (typeof(routing[_k]) != 'object' || routing[_k] === null) delete routing[_k];
        }

        self.envConf[bundle][env].content.routing = routing;
        self.envConf.routing = merge(self.envConf.routing, routing);
    }

    /**
     * Returns the routing table for a specific bundle/env, or the merged global
     * routing map when called without arguments.
     *
     * @memberof module:gina/core/config
     * @param {string} [bundle] - Bundle name; omit to return the global routing map
     * @param {string} [env] - Environment name; defaults to the active env
     * @returns {object} Routing rules object
     */
    this.getRouting = function(bundle, env) {

        if (typeof(env) == 'undefined') {
            env = self.env || self.Env.get()
        }

        if ( typeof(bundle) != 'undefined' ) {
            return self.envConf[bundle][env].content.routing
        }

        return self.envConf.routing;
    }

    /**
     * Stores the reverse routing table for a bundle/env/scope combination and
     * merges it into the global `envConf.reverseRouting` map.
     *
     * @memberof module:gina/core/config
     * @param {string} bundle - Bundle name
     * @param {string} env - Environment name
     * @param {string} scope - Scope name
     * @param {object} reverseRouting - Reverse routing rules object
     */
    this.setReverseRouting = function(bundle, env, scope, reverseRouting) {

        if (!self.envConf.reverseRouting)
            self.envConf.reverseRouting = {};

        if (!self.envConf[bundle][env].content)
            self.envConf[bundle][env].content = {};

        self.envConf[bundle][env].content.reverseRouting = reverseRouting;
        self.envConf.reverseRouting = merge(self.envConf.reverseRouting, reverseRouting);
    }


    if (!opt) {

        /**
         * Replaces the registered bundles list (used when Config is called
         * without `opt` to inject a pre-computed bundle array).
         *
         * @memberof module:gina/core/config
         * @param {string[]} bundles - Array of bundle names
         */
        this.setBundles = function(bundles) {
            self.bundles = bundles
        }

        if (Config.instance)
            return Config.instance;

    } else {

        //Defined before init.
        var env = opt.env, _ready = {err:'not ready', val: null};

        this.env = opt.env;


        /**
         * Registers a one-time listener for the `'config#complete'` event
         * and returns `self` for chaining.
         *
         * @memberof module:gina/core/config
         * @param {function} callback - `function(err, config)` called once config is ready
         * @returns {Config} `self` for chaining
         *
         * @example
         * var config = new Config(opt);
         * config.onReady(function(err, conf) {
         *     if (err) throw err;
         *     // conf.envConf is now populated
         * });
         */
        this.onReady = function(callback) {
            // #B10-fix: if config#complete was already emitted (e.g. because
            // lib.SessionStore(session) triggered Config loading at module-eval time
            // before gna.start() ran), call the callback immediately so the
            // startup sequence is not silently stuck waiting for an event that
            // will never fire again.
            if (Config.initialized && self.bundlesConfiguration) {
                setImmediate(function() {
                    callback(null, self.bundlesConfiguration);
                });
            } else {
                self.once('config#complete', function(err, config) {
                    callback(err, config)
                });
            }
            return self
        };

        init(opt, contextResetNeeded)
    }

    return this
};

Config = inherits(Config, EventEmitter);
module.exports = Config