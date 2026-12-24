/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

//Imports.
var fs              = require('fs');
var EventEmitter    = require('events').EventEmitter;
var corePath        = getPath('gina').core;
var Config          = require( corePath + '/config' );
var config          = new Config();
var lib             = require('gina').lib;
var console         = lib.logger;
var math            = lib.math;
var inherits        = lib.inherits;
//var merge           = lib.merge;
var configLib     = new lib.Config();
var modelUtil       = new lib.Model();
var Module          = require('module');
var connectRetry    = require('./../connectors/connect-retry');

//dev     = require(_(corePath + '/dev') ),


/**
 * @class Model
 * @constructor
 * @this {Model}
 * @extends EventEmitter
 *
 * Resolves a bundle connector, loads its entities, and emits `model#ready`
 * when the database connection is established.
 *
 * @param {string} namespace - Bundle/connector namespace, e.g. `'myBundle/mongo'`
 * @param {object} [_config] - Optional pre-loaded config object (skips `getConfigSync`)
 *
 * @package     Gina
 * @namespace
 * @author      Rhinostone <contact@gina.io>
 * @api         Public
 */
function Model(namespace, _config) {
    var self = this;
    this.i = 0;
    var local = {
        connectorPath: null,
        connection: null,
        files: {},
        toReload: [],
        trying: 0
    };

    var _configuration = null;
    var _connector = null;

    var isCacheless = (process.env.NODE_ENV_IS_DEV == 'false') ? false : true;
    //var isStandalone = config.Host.isStandalone();


    var setup = function(namespace) {
        if ( typeof(namespace) == 'undefined' || namespace == '') {
            console.error('[MODEL]['+ namespace +'] MODEL:ERR:1 EEMPTY: Model namespace',  __stack);
        }

        var model, namespace = namespace.split(/\//g);
        _connector = namespace[1];// the connectors.json entry key; the model folder is named by the entry's `database` (#B901)
        var bundle = namespace[0];
        namespace.shift();
        //Capitalize - Normalize
        if (namespace.length > 1) {
            //            for (var i; i<namespace.length; ++i) {
            //                namespace[i] = namespace[i].substring(0, 1).toUpperCase() + namespace[i].substring(1);
            //            }

            model = namespace.join(".");
        } else {
            //Dir name.
            model = namespace[0];
        }


        console.debug('[MODEL][' + model +'] Bundle: '+ bundle);
        //console.debug('[MODEL][' + model +'] Model: '+ model);
        self.name       = _connector;
        self.bundle     = bundle;
        self.model      = model;

        self.modelDirName = model;
        var modelConnectors = getContext('modelConnectors');
        if (modelConnectors) {
            self.connectors = getContext('modelConnectors')[self.name];
            self.database   = self.connectors.database;
            self.connector  = self.connectors.connector;
        } else {
            self.connectors = {};
        }

    }

    /**
     * Init — reads the entry's configuration, creates the bundle's models root when
     * it is missing, then loads the entry's connector and emits `model#ready`.
     *
     * It creates no directory per entry (#B901): each ORM connector factory creates
     * and reads `models/<database>/entities` itself.
     *
     * @inner
     * @private
     * @param {function} [reload] - Passed by `reload()`; not read
     * @returns {Model} self
     * */
    var init = function(reload) {

        var bundle          = self.bundle;
        var model           = self.model;
        var connectorPath   = null;

        // this is supposed to happen on load or for dev env; on reload, with a checksum
        var conf        = getConfigSync(bundle);
        //local.locals    = conf.locals;

        if (conf) {
            _configuration = conf.connectors;
            self.connector = _configuration[self.name].connector;

            console.debug('[MODEL][' + model +'] About to scan: '+ conf.path);
            //TODO - More controls...

            //For now, I just need the F..ing entity name.
            connectorPath       = local.connectorPath = _(GINA_FRAMEWORK_DIR +'/core/connectors/'+ self.connector);
            // #B901 — an entry's entities are read by its connector's factory, from
            // `models/<database>/entities`, which the factory creates when missing; the
            // redis and ai connectors read no directory. This used to create
            // `models/<entry key>/entities` as well, a directory nothing reads, so an
            // entry named differently from its database, or one with no models, left an
            // empty one behind. Only the models root is kept: the Couchbase reconnect
            // checks that it exists before it reloads the models (connector.v4.js,
            // connector.v3.js).
            var modelsPath      = _(conf.path);
            if ( !fs.existsSync(modelsPath) ) {
                new _(modelsPath).mkdirSync();
            }

            connectorPath   = _(connectorPath + '/lib/connector.js');
            console.debug('[MODEL][' + model +'] Loading Connector: ' + connectorPath);
            //Getting Entities Manager.
            var exists = fs.existsSync(connectorPath);
            if (exists) {
                if (isCacheless) {
                    delete require.cache[require.resolve(_(connectorPath, true))];
                }

                console.debug('[MODEL][' + model +'] Using connector path: ' + _(connectorPath, true));
                var Connector = require(_(connectorPath, true));
                console.debug('[MODEL][' + model +'] Connecting ... ');
                self.connect(
                    Connector,
                    function onConnect(err, conn) {
                        if (err) {
                            console.error('[MODEL][' + model +']', err.stack);
                            self.emit('model#ready', err, self.bundle, self.name, null)

                        } else {
                            local.connection = conn;
                            self.emit('model#ready', false, self.bundle, self.name, conn)
                        }
                    }
                )
            } else {//Means that no connector was found in models.

                //finished.
                // No connector file exists on this path, so there is no connection to pass.
                // (Previously passed `conn`, undefined in this scope → ReferenceError in the
                //  error path itself; mirrors the null passed by the sibling error emits above/below.)
                self.emit('model#ready', new Error('[MODEL]['+ model +'] No connector found'), self.bundle, self.name, null)
            }

        } else {
            console.warn('[MODEL][' + model +'] No configuration found...');
            self.emit('model#ready', new Error('[MODEL][' + model +'] No configuration found for your model: ' + model), self.bundle, self.name, null)
        }

        return self
    }


    /**
     * Instantiate the connector and open a database connection.
     * A MySQL, PostgreSQL or ScyllaDB server that is not up yet is dialled again until the
     * entry's `readyTimeout` is spent (#B1195).
     * Caches the connection result on the connector registry so subsequent
     * calls with the same connector name return immediately.
     *
     * @param {function} Connector - Connector constructor loaded from the connector path
     * @param {function} callback  - `callback(err, conn)`
     * @returns {void}
     */
    this.connect = function(Connector, callback) {
        if ( typeof(self.connectors[_connector]) == 'undefined' ) {
            //console.debug('[MODEL] Need to create connector instance ...');
            self.connectors[_connector] = {};
            var entry     = self.getConfig(_connector);
            var connector = new Connector(entry);

            // #EVTBUS Slice 2b — bridge a connector's recurring lifecycle 'ready'
            // emit onto the live Inspector event signal. couchbase re-fires 'ready'
            // on every reconnect (its keepAlive ping + onError handler re-run
            // connect()), so this surfaces connection churn in the Inspector. Generic:
            // only couchbase emits 'ready' today, but any connector that re-emits it
            // is covered. Attached ONCE here in the construct-once branch (the
            // connector instance is cached + retained for the process life), so
            // reconnect re-emits reuse this single listener — no per-reconnect
            // accumulation; the onReady consumer below is a one-shot .once('ready').
            // Lifecycle events fire outside any request, so they reach the live
            // stream only via the Slice 2b always-on emit (no per-request snapshot).
            // Gated on the same allow-list as the entity bridge (default [] → inert,
            // the opt-in IS the flood control); ships only a framework-controlled
            // {ok,error} summary tagged source 'framework', never connection
            // internals. Whole block try/catch'd so a bridge failure never breaks
            // connector setup.
            connector.on('ready', function(_evErr) {
                try {
                    if ( process.gina && process.gina._inspectorEventTopics && process.gina._inspectorEventTopics.length ) {
                        var _ie     = require('lib/inspector-events');
                        var _evName = _connector + '#ready';
                        if ( _ie.matchTopics(_evName, process.gina._inspectorEventTopics) ) {
                            _ie.emit(_evName, { ok: !_evErr, error: (_evErr && _evErr.message) || null }, 'framework');
                        }
                    }
                } catch (_evBridgeErr) {}
            });

            // #B1195 — a database server that is not up yet is dialled again, within the
            // entry's `readyTimeout`. Other connector types get the plain `onReady` call.
            connectRetry.connectWithRetry(
                {
                    type    : self.connector,
                    name    : _connector,
                    timeout : entry.readyTimeout,
                    logger  : console
                },
                function dial(cb) {
                    connector.onReady(cb);
                },
                function onConnected(err, conn){
                    self.connectors[_connector].err = err;
                    self.connectors[_connector].conn = conn;

                    callback(err, conn);
                }
            );

        } else {
            callback(self.connectors[_connector].err, self.connectors[_connector].conn);
        }
    }

    /**
     * Re-run setup and init, refreshing the connector/entity paths from the current config.
     * Useful in dev mode after a hot-reload.
     *
     * @param {object}   conf - Updated configuration (passed through to `init`)
     * @param {function} cb   - Callback forwarded to `init`
     * @returns {void}
     */
    this.reload = function(conf, cb) {
        setup(namespace);
        init(cb)
    }

    /**
     * Retrieve the model configuration for a bundle synchronously.
     *
     * @inner
     * @param {string} bundle  - Bundle name
     * @param {number} [i]     - Retry counter (internal, starts at 0)
     * @returns {object|undefined} `{ connectors, path }` or throws when not found
     */
    var getConfigSync = function(bundle, i) {
        var i = i || 0;

        var configuration = null;
        var env             = null
            , conf          = null
            , connectors    = null
        ;
        if ( typeof (_config) != 'undefined' ) {
            configuration = _config;
            env = _config.env;
            conf = _config;
            connectors = _config.content.connectors;
        } else {
            configuration = config.getInstance(bundle);
            env = configuration.Env.current;
            conf = configuration.Env.getConf(bundle, env);
        }
        console.debug('[MODEL][' + _connector + '][getConfigSync] env ', conf.env);
        console.debug('[MODEL][' + _connector + '][getConfigSync] configuration modelsPath ', conf.modelsPath);
        console.debug('[MODEL][' + _connector + '][getConfigSync] connectors ', connectors);

        // try {

        //     var locals = _locals = configLib.getSync('gina', 'locals.json')
        // } catch (err) {
        //     console.emerg('[MODEL][' + _connector +'] Error while calling `Model::getConfigSync()` '+ err.stack||err.message);
        //     if ( i < 10) {
        //         console.debug('[MODEL][' + _connector +'] About to retry to load locals.json');
        //         setTimeout(function(){

        //             i = i+1;
        //             console.debug('[MODEL][' + _connector +'] Retry ('+i+') ...');
        //             return getConfigSync(bundle, i)
        //         }, 300)

        //     } else {
        //         throw new Error('Config could not be loaded');
        //         process.exit(1)
        //     }
        //     return false
        // }

        if ( typeof(configuration) != 'undefined' /**&& locals*/) {

            // configuration object.
            var confObj = {
                connectors  : connectors,
                path        : conf.modelsPath
            };

            return confObj
        } else {
            throw new Error('[MODEL][' + _connector +'][getConfigSync] Config not instantiated');
            return undefined
        }
    }

    /**
     * Get Model Configuration
     *
     * @returns {object|undefined} configuration
     * */
    this.getConfig = function(connector){
        connector = ( typeof(connector) == 'undefined' ) ?  _connector : connector;

        if (_configuration) {
            return ( typeof(connector) != 'undefined' ) ? _configuration[connector] : undefined
        } else {
            return undefined
        }
    }


    /**
     * Register a one-time listener for `model#ready`, then kick off setup and init.
     * This is the primary entry point: call it after constructing a Model instance.
     *
     * @param {function} callback - `callback(err, bundle, model, conn)`
     * @param {Error|null}  callback.err    - Connection error, or `null` on success
     * @param {string}      callback.bundle - Bundle name
     * @param {string}      callback.model  - Model/connector name
     * @param {object|null} callback.conn   - Database connection, or `null` on error
     * @returns {Model} self
     *
     * @example
     * var model = new Model('myBundle/mongo');
     * model.onReady(function(err, bundle, name, conn) {
     *     if (err) throw err;
     *     // use conn
     * });
     */
    this.onReady = function(callback) {
        self.once('model#ready', function(err, bundle, model, conn) {
            // entities == null when the database server has not started.
            if ( err ) {
                console.error(err.stack||err.message)
                //console.debug('No entities found for ['+ self.name +':'+ entityName +'].\n 1) Check if the database is started.\n2) Check if exists: /models/entities/'+ entityName);
            }
            callback(err, bundle, model, conn)
        });
        setup(namespace);
        return init()
    };

    return this
};
Model = inherits(Model, EventEmitter);
module.exports = Model
