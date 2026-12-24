/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */
'use strict';

var EventEmitter = require('events').EventEmitter;
var gina         = require('../../../../core/gna');
var lib          = gina.lib;
var console      = lib.logger;
var inherits     = lib.inherits;
var connectRetry = require('./../../connect-retry');
var queryTimeout = require('./../../query-timeout');

/**
 * MySQL connector — creates a mysql2 connection pool.
 *
 * `mysql2` is loaded from the **project's** node_modules so the framework
 * has zero hard dependency on it. Install it in your project:
 *   npm install mysql2
 *
 * connectors.json entry:
 * {
 *   "mydb": {
 *     "connector": "mysql",
 *     "host": "127.0.0.1",
 *     "port": 3306,
 *     "database": "mydb",
 *     "username": "root",
 *     "password": "secret",
 *     "connectionLimit": 10
 *   }
 * }
 *
 * `database` names both the logical model directory (`models/<database>/entities/`)
 * and the MySQL database to connect to.
 * `connectionLimit` defaults to 10 when absent.
 * `ssl` is passed through to mysql2 as-is when present.
 *
 * @class MysqlConnector
 * @constructor
 * @param {object}  conf                    - Connector config from connectors.json
 * @param {string}  conf.database           - MySQL database name
 * @param {string}  [conf.host]             - MySQL host (default: 127.0.0.1)
 * @param {number}  [conf.port]             - MySQL port (default: 3306)
 * @param {string}  [conf.username]         - MySQL user
 * @param {string}  [conf.password]         - MySQL password
 * @param {number}  [conf.connectionLimit]  - Pool connection limit (default: 10)
 * @param {object}  [conf.ssl]              - SSL options passed directly to mysql2
 * @param {number}  [conf.readyTimeout]     - Boot budget in ms, retries included, read by the model layer (default: 50000)
 * @param {number}  [conf.retryTimeout]     - How long a query dials again when it cannot get a connection, in ms (default: 2000, 0 = off)
 * @param {number}  [conf.queryTimeout]     - How long a statement waits for its answer before its connection is closed, in ms (default: no limit)
 */
function MysqlConnector(conf) {
    var _conn = null;
    var _err  = null;
    var _retries = false; // set once the pool dials again for a query

    var init = function(conf) {
        var mysql;
        try {
            var mysql2Path = _(getPath('project') + '/node_modules/mysql2', true);
            mysql = require(mysql2Path);
        } catch (e) {
            _err = new Error(
                '[MysqlConnector] mysql2 is not installed in your project.\n'
                + 'Run: npm install mysql2\n'
                + e.message
            );
            return;
        }

        var poolConf = {
            host              : conf.host     || '127.0.0.1',
            port              : conf.port     || 3306,
            user              : conf.username,
            password          : conf.password || '',
            database          : conf.database,
            connectionLimit   : conf.connectionLimit || 10,
            waitForConnections : true,
            queueLimit        : 0
        };
        if (conf.ssl) poolConf.ssl = conf.ssl;

        try {
            _conn = mysql.createPool(poolConf);
            _conn._name = conf.database;
            // #B1195 — before the first connection is opened, so that every one has the limit.
            var label = '[MysqlConnector][' + conf.database + '] ';
            queryTimeout.limitStatements(_conn, {
                ms    : queryTimeout.resolveQueryTimeout(conf.queryTimeout, { label: label, logger: console }),
                label : label
            });
            console.debug('[MysqlConnector] pool created for: ' + conf.database);
        } catch (e) {
            _err = new Error('[MysqlConnector] Failed to create pool: ' + e.message);
        }
    };

    /**
     * Register a one-time ready callback. Async — verifies pool connectivity
     * with a single `getConnection` ping before calling back.
     *
     * One attempt. It may be called again after a failure: at boot the model layer does,
     * until the entry's `readyTimeout` is spent (core/connectors/connect-retry.js, #B1195).
     * A failure carries the driver's error as `cause`.
     *
     * @param {function} fn - `fn(err, conn)` where `conn` is the mysql2 Pool.
     */
    this.onReady = function(fn) {
        if (_err) return fn(_err, null);

        _conn.getConnection(function(err, connection) {
            if (err) {
                fn(new Error('[MysqlConnector] Connection failed: ' + (err.message || err.code), { cause: err }), null);
                return;
            }
            connection.release();
            console.debug('[MysqlConnector] connected to: ' + _conn._name);
            // #B1195 — from here on, a query that cannot get a connection dials again for a short time.
            if (!_retries) {
                _retries = true;
                connectRetry.retryAcquire(_conn, {
                    type    : 'mysql',
                    label   : '[MysqlConnector][' + _conn._name + '] ',
                    timeout : conf.retryTimeout,
                    logger  : console
                });
            }
            fn(null, _conn);
        });
    };

    init(conf);
}

MysqlConnector = inherits(MysqlConnector, EventEmitter);
module.exports  = MysqlConnector;
