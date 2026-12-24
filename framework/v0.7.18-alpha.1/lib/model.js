/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */
var fs          = require('fs');
var merge       = require('./merge');
var console     = require('./logger');
var inherits    = require('./inherits');
var math        = require('./math');
//var checkSum    = math.checkSum;

// Connector types that expose a lowercase-keyed service interface (e.g. the AI
// connector's { client, provider, model, infer, stream }) instead of an
// Uppercase-keyed entity manager. These bypass the entity-class build loops
// (in loadAllModels#done and reloadModels): their factory result is merged onto
// the model object as-is, so getModel(name) returns the service methods
// (e.g. .infer / .stream). Routing here BEFORE the entity-class guard is what
// makes getModel('<aiConnector>') expose infer/stream — without it the guard
// throws on the first lowercase key (`client`). Keep this predicate identical in
// both builder branches; a new service connector opts in by name here.
var SERVICE_CONNECTOR_TYPES = { ai: true };

/**
 * @module lib/model
 * @description Singleton registry that tracks loaded models, entities, and
 * database connections across bundles. Used internally by the framework — do
 * not instantiate directly; access via `lib.Model` or the injected `modelUtil`
 * context key.
 */

/**
 * Internal model registry — singleton.
 *
 * @class ModelUtil
 * @constructor
 * @this {ModelUtil}
 *
 * @package     Gina.Lib
 * @author      Rhinostone <contact@gina.io>
 * @api public
 */
/**
 * #B555 — the key `updateModel()` writes an entity class under on its model.
 *
 * `core/model/entity.js` lowercases the first character of the class name and
 * appends `Entity` when absent, so class `User` is reachable as
 * `getModel('<connector>').userEntity` (plus a suffix-less `user` alias).
 *
 * @private
 * @param {string} className - the entity class name the connector stamped
 * @returns {string} the model key
 *
 * @example
 * _expectedEntityKey('User');       // 'userEntity'
 * _expectedEntityKey('UserEntity'); // 'userEntity'
 */
var _expectedEntityKey = function(className) {
    var key = className.substring(0, 1).toLowerCase() + className.substring(1);
    return ( /Entity$/.test(key) ) ? key : key + 'Entity';
};

/**
 * #B555 — name every declared entity class that did NOT reach its model.
 *
 * Attaching happens as a side effect of constructing the entity: only
 * `setListeners()` calls `modelUtil.updateModel()`, and the entity registry's
 * singleton short-circuit skips it. Before #B555 that short-circuit fired
 * whenever two connectors of one bundle declared a class of the same name, and
 * the loser's model was served with no entities at all — silently, which is the
 * part that made it expensive. This turns that silence into a boot failure.
 *
 * An entity that sets `hasOwnEvents` opts out of the event wiring, and
 * `setListeners()` returns before `updateModel()` for it, so it is legitimately
 * absent and must not be reported. It is identified from the instance rather
 * than the class because the flag is read off the constructed entity.
 *
 * @private
 * @param {object} modelObject     - `self.models[bundle][connector]`
 * @param {object} entitiesManager - the connector's class map
 * @param {object} instances       - className -> constructed instance
 * @returns {Array<string>} class names with no model entry (empty when healthy)
 *
 * @example
 * _unattachedEntities({ userEntity: {} }, { User: fn, Order: fn }, {}); // ['Order']
 */
var _unattachedEntities = function(modelObject, entitiesManager, instances) {
    var missing = [];
    for (var className in entitiesManager) {
        var instance = instances ? instances[className] : null;
        if ( instance && instance.hasOwnEvents ) {
            continue;
        }
        if ( !modelObject || !modelObject[ _expectedEntityKey(className) ] ) {
            missing.push(className);
        }
    }
    return missing;
};

/**
 * #B617 — end the boot on a model-loading failure, the #B57 way: an `emerg`
 * line, the same text flushed synchronously to stderr, and exit code 1.
 *
 * The model-building block of `loadAllModels` runs inside the connector's own
 * ready callback. On a synchronous connector (sqlite) a throw there reaches the
 * #B57 catch in `core/gna.js`. On an asynchronous one it stayed inside the
 * driver's callback chain, never reached that catch, and the boot stopped
 * half-built without failing. How it surfaced depended on the driver: duckdb (a
 * `.then()` callback) turned it into an unhandled rejection that `core/gna.js`
 * only logs, and the process exited 0 (measured); the couchbase SDK 4.x calls
 * its connect callback from a promise wrapper whose `.catch` calls the same
 * callback again with the error, so it was logged as a failure to connect and
 * retried (read from the SDK 4.1.3 source); mysql2 absorbs it inside its
 * packet handler with no log line (read from the mysql2 3.23.3 source).
 * Catching it where it is raised gives every connector the same outcome.
 *
 * @private
 * @param {Error|*} err - what the model-building block threw
 * @returns {void} never returns: the process exits with code 1
 *
 * @example
 * try { buildModels(); } catch (modelErr) { _abortModelLoading(modelErr); }
 */
var _abortModelLoading = function(err) {
    var msg = '[ FRAMEWORK ] Model loading failed — aborting boot: ' + ( (err && (err.stack || err.message)) || err );
    console.emerg(msg);
    // boot-exit flush: process.exit() truncates async stdout/stderr on a pipe
    // (e.g. bin/gina-container); fs.writeSync blocks until flushed.
    try { fs.writeSync(2, msg + '\n'); } catch (_e) { /* best-effort */ }
    process.exit(1);
};

function ModelUtil() {
    var self        = this;
    var cacheless   = (process.env.NODE_ENV_IS_DEV == 'false') ? false : true;

    /** @inner @constructor */
    var init = function() {

        if ( !ModelUtil.instance && !getContext('modelUtil') ) {
            self.models             = self.models || {}; // used when getModel(modelName) is called
            self.entities           = {};
            self.entitiesCollection = {}; // used when getEntity(entityName) is called - handles entity relations
            self.files              = {};
            ModelUtil.instance      = self;

            setContext('modelUtil', ModelUtil.instance);

            return self
        } else {
            //if (!ModelUtil.instance) {
            //    ModelUtil.instance = getContext('modelUtil')
            //}
            //self = ModelUtil.instance;
            //ModelUtil.instance = getContext('modelUtil');
            //ModelUtil.instance = ModelUtil.instance || getContext('modelUtil');
            //self = merge(self, ModelUtil.instance, true);
            // return self
            return ModelUtil.instance || getContext('modelUtil')
        }
    }

    this.setConnection = function(bundle, name, conn) {
        if (arguments.length > 1) {
            if (!self.models) {
                self.models = {}
            }
            if (!self.entitiesCollection) {
                self.entitiesCollection = {}
            }
            if (!self.models[bundle]) {
                self.models[bundle] = {}
            }
            if (!self.entitiesCollection[bundle]) {
                self.entitiesCollection[bundle] = {}
            }
            if ( typeof(name) == 'undefined' || name == '' ) {
                throw new Error('Connection must have a name !')
            }

            if (typeof(self.models[bundle][name]) == 'undefined') {
                self.models[bundle][name] = {};
                if (!self.files[bundle]) {
                    self.files[bundle] = {}
                }
                self.files[bundle][name] = {}
            }

            if (typeof(self.entitiesCollection[bundle][name]) == 'undefined') {
                self.entitiesCollection[bundle][name] = {};
            }


            self.models[bundle][name]['_connection'] = conn;
            self.entitiesCollection[bundle][name]['_connection'] = conn;
        } else {
            self.models[bundle] = {};
            self.entitiesCollection[bundle] = {}
        }

        //setContext('modelUtil.entitiesCollection', self.entitiesCollection, true)
        ModelUtil.instance.entitiesCollection = self.entitiesCollection;
    }

    /**
    *
    * @param {string} name - Entity name
    * @param {object} module
    *
    * */
    this.setModelEntity = function(bundle, model, name, module) {
        var cacheless   = (process.env.NODE_ENV_IS_DEV == 'false') ? false : true;

        if (arguments.length > 1) {
            if (!self.entities) {
                self.entities = {}
            }

            if (!self.entities[bundle]) {
                self.entities[bundle] = {}
            }

            if ( typeof(name) == 'undefined' || name == '' ) {
                throw new Error('`modelUtil cannot set `modelEntity whitout a name !')
            }

            if( !self.entities[bundle][model] ) {
                self.entities[bundle][model] = {}
            }

            if ( !/Entity$/.test(name) ) {
                name = name + 'Entity'
            }
            self.entities[bundle][model][name] = module

        } else {
            self.entities[bundle][model] = arguments[0]
        }

        setContext('modelUtil.entities', self.entities, true);
        ModelUtil.instance.entities = self.entities;
    }

    this.updateModel = function(bundle, model, name, entityObject) {

        if ( typeof(model) == 'undefined' || model == '' ) {
            throw new Error('`modelUtil` cannot update `entityObject` whitout a connector !')
        }

        if ( typeof(name) == 'undefined' || name == '' ) {
            throw new Error('`modelUtil` cannot set `modelEntity` whitout a name !')
        }

        if (!self.models[bundle][model][name]) {
            self.models[bundle][model][name] = {}
        }

        self.models[bundle][model][name] =  entityObject;

        // Register a short-name alias (without the "Entity" suffix) so
        // controllers can use `db.link` instead of `db.linkEntity`.
        if (/Entity$/.test(name)) {
            var _shortName = name.replace(/Entity$/, '');
            if (_shortName && !self.models[bundle][model][_shortName]) {
                self.models[bundle][model][_shortName] = entityObject;
            }
        }

        ModelUtil.instance.models = self.models;
        setContext('modelUtil.models', self.models, true);

        return self.models[bundle][model][name]
    }

    this.updateEntities = function(bundle, model, name, entityObject) {

        if ( typeof(model) == 'undefined' || model == '' ) {
            throw new Error('`modelUtil` cannot update `entityObject` whitout a connector !')
        }

        if ( typeof(name) == 'undefined' || name == '' ) {
            throw new Error('`modelUtil` cannot set `modelEntity` whitout a name !')
        }

        if (!self.entitiesCollection[bundle][model][name]) {
            self.entitiesCollection[bundle][model][name] = {}
        }

        self.entitiesCollection[bundle][model][name] =  entityObject;

        return self.entitiesCollection[bundle][model][name]
    }

    this.setModel = function(bundle, name, obj) {
        if (arguments.length > 2) {
            if ( typeof(name) == 'undefined' || name == '' ) {
                var name = 'global'
            }

            if (!self.models[bundle]) {
                self.models[bundle] = {}
            }
            if (!self.entitiesCollection[bundle]) {
                self.entitiesCollection[bundle] = {}
            }
            //entitiesCollection

            if (!self.models[bundle][name]) {
                self.models[bundle][name] = {}
            }
            if (!self.entitiesCollection[bundle][name]) {
                self.entitiesCollection[bundle][name] = {}
            }

            self.models[bundle][name] = merge(self.models[bundle][name], obj);
            self.entitiesCollection[bundle][name] = merge(self.entitiesCollection[bundle][name], obj)

        } else {
            self.models[bundle][name] = {};
            self.entitiesCollection[bundle][name] = {}
        }
    }


    /**
     * Builds the models at boot: one `core/model` Model per connectors.json entry,
     * then, once every entry of the bundle is connected, the entity classes each
     * entry's connector factory returns, attached to that entry's model.
     *
     * Each factory receives `{ model, bundle, database, scope }`: `model` is the
     * entry key, and `database` is the entry's `database`, or its `keyspace` when it
     * sets none (#B909), since the factory reads the entities from
     * `models/<database>/`. A failure while the models are built ends the boot
     * (#B617). An entry whose model is already registered for the bundle is counted
     * without connecting it again (#B556).
     *
     * @param {string[]} bundles - the bundles of this process, the starting one first
     * @param {object} configuration - per bundle and env: `configuration[bundle][env]`,
     *   whose `content.connectors` holds the entries
     * @param {string} env - the env whose configuration is read
     * @param {function} cb - called once, when the models of the first bundle that has
     *   connectors.json entries are built; a bundle with none passes on to the next,
     *   and the bundles after the first one with entries are not loaded (#B910)
     * @returns {void}
     *
     * @example
     * modelUtil.loadAllModels(conf.bundles, config.getInstance(), env, function() {
     *     // getModel('<entry key>') now carries that entry's entities
     * });
     */
    this.loadAllModels = function(bundles, configuration, env, cb) {

        var loadModel = function(b, bundles, configuration, env, cb) {

            var modelObject     = getContext('modelUtil').entities[bundles[b]] // to check if already laoded
                , bundle        = bundles[b]
                , len           = bundles.length
                , conf          = configuration[bundle][env]
                , connectors    = conf.content['connectors'] || undefined
                , modelConnectors  = {};


            if ( typeof(connectors) != 'undefined' && connectors != null) {
                var Model = require( _( getPath('gina').core + '/model') );
                var mObj = {};

                var models = connectors;

                // #B556 — this warning read `connector`, a name declared nowhere in this scope (a
                // ReferenceError had it run). It cannot run: `connectors` above is the entry list
                // `|| undefined`, so it is truthy here. It names the bundle, the one value in scope.
                if ( !models || typeof(models) == 'undefined' ) {
                    console.warn('no models attached to bundle '+ bundle);
                }

                // Count only actual connector entries (skip annotations like $schema)
                var _connectorCount = 0;
                for (var _ck in models) {
                    if (models.hasOwnProperty(_ck) && typeof(models[_ck]) == 'object' && models[_ck] !== null) {
                        ++_connectorCount;
                    }
                }

                // #B29 — a connectors.json with no actual connector entries (only a
                // `$schema` annotation — the `bundle:add` scaffold default — or an empty
                // `{}`) leaves `models` a truthy object with zero object-valued keys, so
                // the guard above entered this connector branch. The connector loop below
                // `continue`s past every non-object key, so `done()` (the sole `cb()`
                // caller) is never reached and the boot stalls before `.listen()`. Treat a
                // zero-connector config like the no-connectors `else` branch: advance to
                // the next bundle (or finish), firing the completion callback.
                if (_connectorCount === 0) {
                    if (b < bundles.length-1) {
                        loadModel(b+1, bundles, configuration, env, cb)
                    } else {
                        cb()
                    }
                    return;
                }

                var t = 0;

                var done = function(connector, modelConnectors) {
                    if ( typeof(models[connector]) != 'undefined' ) {
                        ++t
                    } else {
                        console.error('connector '+ connector +' not found in configuration')
                    }

                    if ( t == _connectorCount ) {
                        // #B617 — everything that builds the models below runs inside the
                        // connector's ready callback, so on an async connector a throw here (the
                        // uppercase guard, a connector's entity-manager factory, an entity
                        // constructor) stayed inside the driver's callback chain — logged as an
                        // unhandled rejection, re-delivered as a connection error, or swallowed,
                        // depending on the driver — and the boot was left half-built. End it the
                        // #B57 way instead. cb(), the boot's continuation, stays OUTSIDE the try
                        // so a later boot failure is never reported as a model failure. The body
                        // keeps its original indentation.
                        try {
                        setContext('modelConnectors', modelConnectors);

                        var conn                = null
                            , connectorPath     = null
                            , entitiesManager   = null
                            , entitiesObject    = null
                            , foundInitError    = false;

                        // end - now, loading entities for each `loaded` model
                        for (var bundle in self.models) {

                            for (var name in self.models[bundle]) {//name as connector name
                                conn            = self.models[bundle][name]['_connection'];
                                connectorPath   = _(GINA_FRAMEWORK_DIR + '/core/connectors/' + conf.content['connectors'][name].connector);
                                //Getting Entities Manager thru connector.
                                //entitiesManager = new require( _(modelPath + '/index.js', true) )(conn)[name](conn, { model: name, bundle: bundle, database: conf.content['connectors'][name].database });
                                // #B909 — `database` names the directory the factory reads the entities
                                // from (`models/<database>/`). An entry that sets no `database` names it
                                // with its `keyspace`, as every ScyllaDB example in the guides does; an
                                // entry that sets `database` keeps it, also alongside `keyspace`.
                                entitiesManager = require( _(connectorPath + '/index.js', true) )(conn, { model: name, bundle: bundle, database: conf.content['connectors'][name].database || conf.content['connectors'][name].keyspace, scope: conf.content['connectors'][name].scope });

                                self.setConnection(bundle, name, conn);

                                // AI / service connectors return a lowercase-keyed public interface
                                // ({ client, provider, model, infer, stream }) rather than an Uppercase-keyed
                                // entity manager. Merge that interface onto the model object — preserving the
                                // _connection + getConnection already set by onModelReady — and skip the entity
                                // loops below, whose Uppercase-first guard would otherwise throw on the first
                                // lowercase key (`client`).
                                if ( SERVICE_CONNECTOR_TYPES[ conf.content['connectors'][name].connector ] ) {
                                    for (var svcKey in entitiesManager) {
                                        self.models[bundle][name][svcKey] = entitiesManager[svcKey];
                                    }
                                    continue;
                                }

                                // step 1: creating entities classes in the context
                                // must be done only when all models conn are alive because of `cross models/database use cases`
                                for (var nttClass in entitiesManager) {
                                    //console.debug('Trying to create NTT: ', nttClass);
                                    if ( !/^[A-Z]/.test( nttClass ) ) {
                                        throw new Error('Entity Class `'+ nttClass +'` should start with an uppercase !');
                                        foundInitError = true
                                    }
                                    self.setModelEntity(bundle, name, nttClass, entitiesManager[nttClass])
                                }

                                // step 2: creating entities instances
                                // #B555 — the instances are retained: attaching is a SIDE EFFECT
                                // of construction, so the only way to know a class reached its
                                // model is to look afterwards, and `hasOwnEvents` (a legitimate
                                // opt-out) is readable only off the instance.
                                var nttInstances = {};
                                for (var nttClass in entitiesManager) {
                                    nttInstances[nttClass] = new entitiesManager[nttClass](conn);
                                }

                                // #B555 — fail fast on a declared-but-unattached entity. This
                                // used to pass silently: the bundle listened and served, and
                                // every call on the missing entity failed at request time with a
                                // TypeError naming nothing. Fail-fast matches #B57 and every
                                // other model-init failure path.
                                var nttMissing = _unattachedEntities(self.models[bundle][name], entitiesManager, nttInstances);
                                if ( nttMissing.length > 0 ) {
                                    var nttErr = '[ MODEL ][ '+ bundle +' ][ '+ name +' ] '
                                        + nttMissing.length +' entity class(es) declared but not attached to this model: '
                                        + nttMissing.join(', ') +' — aborting boot.\n'
                                        + 'Their classes are registered, but `getModel(\''+ name +'\')` carries no '
                                        + nttMissing.map(_expectedEntityKey).join(', ') +', so every call on them would '
                                        + 'fail at request time.\n'
                                        + 'Most likely another connector in this bundle resolves to the same '
                                        + '`models/<database>/entities` directory and declares the same class name(s). '
                                        + 'Give each connector its own entity directory, or rename the colliding class.';
                                    console.emerg(nttErr);
                                    // boot-exit flush: process.exit() truncates async stdout on a pipe
                                    fs.writeSync(2, nttErr + '\n');
                                    process.exit(1);
                                }

                            }
                        }

                        setContext('modelUtil', ModelUtil.instance, true);
                        if (foundInitError) process.exit(1);
                        } catch (modelErr) {
                            _abortModelLoading(modelErr);
                        }


                        cb()
                    }
                }

                for (var c in models) {//c as connector name
                    // skip non-connector entries (e.g. $schema annotations in connectors.json)
                    if (typeof(models[c]) != 'object' || models[c] === null) continue;

                    if ( modelObject && typeof(modelObject[c]) != 'undefined' ) {
                        // #B556 — an entry whose model is already registered for this bundle is
                        // counted by its name, `c`. This read `connector`, declared nowhere here: the
                        // call threw a ReferenceError and the boot's callback never ran.
                        done(c, modelConnectors)
                    } else {
                        //e.g. var apiModel    = new Model(config.bundle + "/api");
                        // => var apiModel = getContext('apiModel')
                        console.debug('[ MODEL ][ '+ c +' ][ '+ conf.bundle +' ] loading model');
                        mObj[c + 'Model'] = new Model(conf.bundle + "/" + c, conf);
                        mObj[c+'Model']
                            .onReady(
                            function onModelReady( err, bundle, connector, conn) {
                                if (err) {
                                    console.error(err.stack||err.message||err);
                                    process.exit(1);
                                } else {

                                    if (!modelConnectors[bundle]) {
                                        modelConnectors[bundle] = {}
                                    }
                                    if (!modelConnectors[bundle][connector]) {
                                        modelConnectors[bundle][connector] = {
                                            conn: conn
                                        }
                                    }

                                    if ( typeof(self.models[bundle]) == 'undefined') {
                                        self.models[bundle] = {}
                                    }

                                    if ( typeof(self.models[bundle][connector]) == 'undefined') {
                                        self.models[bundle][connector] = {}
                                    }

                                    if ( typeof(self.models[bundle][connector]['_connection']) == 'undefined' ) {
                                        self.models[bundle][connector]['_connection'] = conn
                                    }

                                    if ( typeof(self.models[bundle][connector]['getConnection']) == 'undefined' ) {// only used when tryin to import multiple models into the same entity
                                        self.models[bundle][connector]['getConnection'] = function() {
                                            return self.models[bundle][connector]['_connection']
                                        }
                                    }

                                    done(connector, modelConnectors)
                                }


                            })
                   }

                }


            } else {
                //throw new Error('no connector found for bundle [ '+ bundle +' ]');
                // this is normal if there is no connector.json found in the source
                if (b < bundles.length-1) {
                    loadModel(b+1, bundles, configuration, env, cb)
                } else {
                    cb()
                }

            }
        };

        loadModel(0, bundles, configuration, env, cb)
    }


    /**
     * Rebuilds every connector's entity manager and entity classes on the live
     * connections: the reload twin of the `done()` step in `loadAllModels`.
     *
     * Callers: the couchbase connectors' reconnect paths (`onPing` in
     * `core/connectors/couchbase/lib/connector.v4.js` and `connector.v3.js`), and
     * `Config#refreshModels` (`core/config.js`), which nothing in the framework
     * calls. It does not serve a dev-mode (cacheless) reload.
     *
     * Each connector factory receives the same `{ model, bundle, database, scope }`
     * infos as at boot. #B624: the reload used to omit `scope`, so a connector whose
     * entry declares one fell back to `NODE_SCOPE` after a reload. #B909: `database`
     * is the entry's `database`, or its `keyspace` when it sets none, since the
     * factory reads the entities from `models/<database>/`.
     *
     * @param {object} conf - the bundle's env conf: `conf.content.connectors` and `conf.modelsPath`
     * @param {function(Error|false)} cb - receives `false` once the rebuild completes. A
     *   connector factory that throws passes its error to `cb` and the loop carries on,
     *   so `cb` then also receives `false` (known, not fixed).
     * @returns {void}
     *
     * @example
     * modelUtil.reloadModels(conf, function(err) {
     *     if (err) console.error(err.stack);
     * });
     */
    this.reloadModels = function(conf, cb) {

        if ( typeof(conf.content['connectors']) != 'undefined' && conf.content['connectors'] != null ) {

            var models              = conf.content.connectors
                , conn              = null
                , foundInitError    = false
                , connectorPath     = null
                , entitiesManager   = null
                , modelConnectors   = null;


            // end - now, loading entities for each `loaded` model
            for (var bundle in self.models) {

                for (var name in self.models[bundle]) { //name as connector name

                    self.models[bundle][name] = {};

                    if ( typeof(self.models[bundle][name]['_connection']) == 'undefined' ) {
                        self.models[bundle][name]['_connection'] = getContext('modelConnectors')[bundle][name].conn
                    }

                    if ( typeof(self.models[bundle][name]['getConnection']) == 'undefined' ) {// only used when tryin to import multiple models into the same entity
                        self.models[bundle][name]['getConnection'] = function() {
                            return self.models[bundle][name]['_connection']
                        }
                    }

                    conn            = getContext('modelConnectors')[bundle][name].conn;
                    // #B10 fix: conf.connectorsPath is never populated by config.js — use GINA_FRAMEWORK_DIR directly.
                    connectorPath   = _(GINA_FRAMEWORK_DIR + '/core/connectors/' + conf.content['connectors'][name].connector);

                    //Getting Entities Manager thru connector.
                    delete require.cache[require.resolve(_(connectorPath + '/index.js', true))];//child
                    try {
                        //entitiesManager = new require( _(conf.modelsPath + '/index.js', true) )(conn)[name](conn, { model: name, bundle: bundle, database: conf.content['connectors'][name].database });
                        // #B624 — the same infos as the boot call in loadAllModels' done(), scope included.
                        // #B909 — and the same `database`: the entry's `keyspace` when it sets none.
                        entitiesManager = require( _(connectorPath + '/index.js', true) )(conn, { model: name, bundle: bundle, database: conf.content['connectors'][name].database || conf.content['connectors'][name].keyspace, scope: conf.content['connectors'][name].scope });
                    } catch (err) {
                        cb(err)
                    }

                    self.setConnection(bundle, name, conn);

                    // See done() in loadAllModels — AI/service connectors return a lowercase-keyed
                    // public interface, not an entity manager. Re-merge it onto the just-reset model
                    // object (the lines above re-seed _connection/getConnection) and skip the entity
                    // loops + their Uppercase-first guard.
                    if ( SERVICE_CONNECTOR_TYPES[ conf.content['connectors'][name].connector ] ) {
                        for (var svcKey in entitiesManager) {
                            self.models[bundle][name][svcKey] = entitiesManager[svcKey];
                        }
                        console.debug('[ MODEL ][ '+ name +' ][ '+ bundle +'] loaded AI connector ');
                        continue;
                    }
                    // creating entities instances
                    // must be done only when all models conn are alive because of `cross models/database use cases`
                    for (var nttClass in entitiesManager) {
                        if ( !/^[A-Z]/.test( nttClass ) ) {
                            throw new Error('Entity Class `'+ nttClass +'` should start with an uppercase ?');
                            foundInitError = true
                        }
                        self.setModelEntity(bundle, name, nttClass, entitiesManager[nttClass])
                    }

                    for (var nttClass in entitiesManager) {
                        // will force updates on self.models
                        new entitiesManager[nttClass](conn);
                    }

                    console.debug('[ MODEL ][ '+ name +' ][ '+ bundle +'] loaded model ');
                }
            }


            setContext('modelUtil', self, true);
            ModelUtil.instance = self;

            cb(false)

        } else {
            cb(new Error('[ '+ conf.bundle+' ] no connector found !'))
        }
    }


    /**
     * Get Model by [ bundleName ] & modelName
     *
     * @param {string} [ bundle ] - Bundle name
     * @param {string} model - Model name
     *
     * @returns {object} model - Model entities
     * */
    getModel = function(bundle, model) {
        // R2: test mock override — set via setContext('__mock__', { model: fn })
        var _mock = getContext('__mock__');
        if (_mock && typeof _mock.model === 'function') {
            return _mock.model(bundle, model);
        }

        var ctx       = getContext();

        if (arguments.length == 1 || !bundle) {
            //console.debug(
            //    '\n[ 0 ] = '+ __stack[0].getFileName(),
            //    '\n[ 1 ] = '+ __stack[1].getFileName(),
            //    '\n[ 2 ] = '+ __stack[2].getFileName(),
            //    '\n[ 3 ] = '+ __stack[3].getFileName(),
            //    '\n[ 4 ] = '+ __stack[4].getFileName(),
            //    '\n[ 5 ] = '+ __stack[5].getFileName(),
            //    '\n[ 6 ] = '+ __stack[6].getFileName()
            //);


            // var model       = (arguments.length == 1) ? bundle : model
            //     , file      = ( !/node_modules/.test(__stack[1].getFileName()) ) ?  __stack[1].getFileName() : __stack[2].getFileName()
            //     , a         = file.replace('.js', '').split('/')
            //     , i         = a.length-1
            //     , bundle    = null;
            //
            // var conf        = getContext('gina').config || null;
            // if (conf) {
            //     var bundles     = conf.bundles
            //         , index     = 0;
            //
            //     for (; i >= 0; --i) {
            //         index = bundles.indexOf(a[i]);
            //         if ( index > -1 ) {
            //             bundle = bundles[index];
            //             break
            //         }
            //     }
            // } else {
            //     conf    = getContext();
            //     bundle  = conf.bundle;
            // }




            var model         = (arguments.length == 1) ? bundle : model
                , bundle    = null
                , modelPath   = null
                , file      = null
                , stackFileName = null;
            //, file      = ( !/node_modules/.test(__stack[1].getFileName()) ) ?  __stack[1].getFileName() : __stack[2].getFileName()
            for (var i = 1, len = 10; i<len; ++i) {
                stackFileName = __stack[i].getFileName();
                if ( stackFileName && !/node_modules/.test(stackFileName) ) {
                    file = stackFileName;
                    break;
                }
            }
            var a           = file.replace('.js', '').split('/')
                , i         = a.length-1;

            if (bundle == model) {
                bundle = ctx.bundle
            } else {

                if (ctx.bundles) {
                    for (; i >= 0; --i) {
                        index = ctx.bundles.indexOf(a[i]);
                        if ( index > -1 ) {
                            ctx.bundle = bundle = ctx.bundles[index];

                            break
                        }
                    }
                } else if (ctx.bundle) {
                    bundle = ctx.bundle
                }

            }
        }

        // if (
        //     typeof(ctx.modelUtil.models) != 'undefined'
        //     && typeof(ctx.modelUtil.models) != 'undefined'
        //     && typeof(ctx.modelUtil.models[bundle]) != 'undefined'
        //     && typeof(ctx.modelUtil.models[bundle][model]) != 'undefined'
        // ) {

        // } else {
            // Dev-mode cache bust: ModelUtil.instance may reference a stale
            // constructor function. Fall back to getContext for the live singleton.
            var _modelUtilRef = ModelUtil.instance || getContext('modelUtil');
            if (_modelUtilRef) {
                self.models = _modelUtilRef.models;
            }
        // }

        if ( typeof(model) != 'undefined' && typeof(self.models[bundle]) != 'undefined' ) {

            try {

                if ( typeof(self.models[bundle][model]['getConnection']) == 'undefined' ) {
                    self.models[bundle][model]['getConnection'] = function() {
                        //console.debug('[ MODEL ][ '+ name +' ][ '+ bundle +'] getting model ...');
                        return self.models[bundle][model]['_connection']
                    }
                }

                return self.models[bundle][model]
            } catch (err) {
                return undefined
            }
        } else {
            throw new Error('[ MODEL ][ '+ model +' ][ '+ bundle +'] No model found !');
        }
    }

    /**
     * Get Model Entity
     *
     * @param {string} model
     * @param {string} entityName
     * @param {object} conn
     *
     * @returns {object} entity
     * */
    getModelEntity = function(bundle, model, entityClassName, conn) {
        if ( typeof(entityClassName) != 'undefined' ) {
            var cacheless   = (process.env.NODE_ENV_IS_DEV == 'false') ? false : true;
            try {
                var shortName = entityClassName.substring(0, 1).toLowerCase() + entityClassName.substring(1);

                if (!self.entities) {
                    if (!ModelUtil.instance) {
                        ModelUtil.instance = getContext('modelUtil')
                    }
                    self.entities           = ModelUtil.instance.entities;
                    self.entitiesCollection = ModelUtil.instance.entitiesCollection;
                    self.models             = ModelUtil.instance.models;

                    if (typeof(self.models) == 'function' ) {
                        self.models                 = {};
                        self.models[bundle]         = {};
                        self.models[bundle][model]  = {}
                    }

                }

                //console.debug(parent+'->getEntity('+shortName+')');
                if ( self.models[bundle][model][shortName] /**&& !cacheless*/) { // the !cacheless filter is disabled; reloadModels() does not serve a cacheless reload (#B624)
                    //return self.models[bundle][model][shortName]
                    return self.entitiesCollection[bundle][model][shortName]
                } else {
                    var entityObject = new self.entities[bundle][model][entityClassName](conn)
                    self.entitiesCollection[bundle][model][shortName] = entityObject;

                    //setContext('modelUtil.entitiesCollection', self.entitiesCollection, true);
                    ModelUtil.instance.entitiesCollection = self.entitiesCollection;

                    return entityObject;
                }

            } catch (err) {
                throw err;
                return undefined
            }
        } else {
            return self.entities[bundle][model]
        }
    }


    return init()
};

module.exports = ModelUtil;