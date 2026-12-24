/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */
'use strict';

var fs        = require('fs');
var sqlParser = require('./../sql-parser'); // #SQL1 state-machine comment stripper
var paramRedact = require('./../param-redact'); // #B350 — bound-value redaction for dev/Inspector sinks
var firstAnswer = require('./lib/first-answer'); // #B1196 — mysql2 can answer one statement twice
var lib       = require('./../../../lib') || require.cache[require.resolve('./../../../lib')];
var inherits  = lib.inherits;
var console   = lib.logger;

/**
 * MySQL ORM connector.
 *
 * Wires entity classes with SQL methods read from the bundle's `sql/` directory.
 * SQL files use standard MySQL syntax with `?` positional placeholders.
 * Backed by the `mysql2` pool passed from MysqlConnector.onReady.
 *
 * Bundle model layout:
 * ```
 * models/
 *   <database>/
 *     entities/
 *       UserEntity.js        ← entity class
 *     sql/
 *       User/
 *         findById.sql       ← SELECT … WHERE id = ?
 *         findAll.sql
 *         insert.sql
 * ```
 *
 * SQL file format:
 * ```sql
 * / *
 *  * @param {string}  ?   user id
 *  * @return {object}
 *  * /
 * SELECT * FROM users WHERE id = ?
 * ```
 *
 * `@return` annotation controls result shape:
 *   {object}  → first row or null
 *   {Array}   → all rows (default for a statement that returns rows)
 *   {boolean} → affectedRows > 0 (write) / rows.length > 0 (returns rows)
 *   {number}  → first key of first row (COUNT(*) queries)
 *   (none)    → { changes, insertId } for write ops; all rows otherwise
 *
 * A statement returns rows when mysql2 answers with an array of rows (a
 * SELECT, a WITH … SELECT, a SHOW, an EXPLAIN, a write with RETURNING on
 * MariaDB) instead of a ResultSetHeader (#B1172; before 0.7.15, only a
 * statement that starts with SELECT).
 *
 * Methods return a native Promise with `.onComplete(cb)` for backward compatibility.
 *
 * @class Mysql
 * @constructor
 * @param {object} conn  - mysql2 Pool from MysqlConnector.onReady
 * @param {object} infos - { model, bundle, database, scope }; with no `database`
 *                         (a store-only entry), no model directory is created or read
 * @returns {object}     - Entity class map: { UserEntity: Constructor, … }
 */
function Mysql(conn, infos) {
    var envIsDev    = ( /^true$/i.test(process.env.NODE_ENV_IS_DEV) ) ? true : false;
    var isCacheless = (process.env.NODE_ENV_IS_DEV == 'false') ? false : true;

    // #QI1 — in-memory index map built from indexes.sql at startup.
    // Keys are lowercase table names; values are [{ name, primary }].
    // null when no indexes.sql exists (grey N/A badge in Inspector).
    var _knownIndexes = null;
    /** @type {boolean} #QI2 — true after live introspection has populated _knownIndexes */
    var _liveIntrospected = false;

    // -------------------------------------------------------------------------
    // init — load entities + SQL methods
    // -------------------------------------------------------------------------
    var init = function(conn, infos) {
        var EntitySuperClass = null;
        var entitiesPath     = getPath('bundle') + '/models/' + infos.database + '/entities';
        var files            = [];
        var entities         = {};
        var entityName       = '';
        var Entity           = null;
        var className        = null;
        var filename         = null;

        // EntitySuperClass ────────────────────────────────────────────────────
        filename = getPath('gina').core + '/model/entity.js';
        if (isCacheless) {
            delete require.cache[require.resolve(_(filename, true))];
        }
        EntitySuperClass = require(_(filename, true));

        // Entity JS files ─────────────────────────────────────────────────────
        // #B907 — an entry that names no `database` (a store-only entry) has no
        // model directory: none is created or read (this built `models/undefined/`).
        if (infos.database) {
            if (!fs.existsSync(entitiesPath)) {
                new _(entitiesPath).mkdirSync();
            }
            files = fs.readdirSync(entitiesPath);
        }

        for (var f = 0, fLen = files.length; f < fLen; ++f) {
            if ( /^\./.test(files[f]) || !/\.js$/i.test(files[f]) ) continue;

            if (isCacheless) {
                delete require.cache[require.resolve(_(entitiesPath + '/' + files[f], true))];
            }

            entityName = files[f].replace(/\.js$/i, '');
            className  = entityName.substring(0, 1).toUpperCase() + entityName.substring(1);

            Entity = require(_(entitiesPath + '/' + files[f], true));
            if (typeof Entity !== 'function') continue;

            Entity = inherits(Entity, EntitySuperClass);

            Entity.prototype.name        = className;
            Entity.prototype.model       = infos.model;
            Entity.prototype.bundle      = infos.bundle;
            Entity.prototype.database    = infos.database;
            Entity.prototype._collection = entityName;
            Entity.prototype._scope      = infos.scope || process.env.NODE_SCOPE;
            Entity.prototype._filename   = _(entitiesPath + '/' + files[f], true);

            entities[className] = Entity;
        }

        // SQL method files ────────────────────────────────────────────────────
        var sqlDir = _(getPath('bundle') + '/models/' + infos.database + '/sql');
        if (infos.database && fs.existsSync(sqlDir)) {
            var sqlEntries = fs.readdirSync(sqlDir);
            for (var s = 0, sLen = sqlEntries.length; s < sLen; s++) {
                if ( /^\./.test(sqlEntries[s]) ) continue;
                loadSQL(entities, conn, _(sqlDir + '/' + sqlEntries[s]));
            }

            // #QI1 — load indexes.sql if present
            var indexesFile = _(sqlDir + '/indexes.sql', true);
            if (fs.existsSync(indexesFile)) {
                try {
                    var indexesSrc = fs.readFileSync(indexesFile).toString();
                    _knownIndexes = sqlParser.parseCreateIndexes(indexesSrc);
                } catch (e) {
                    console.warn('[mysql] Failed to parse indexes.sql: ' + e.message);
                    _knownIndexes = {};
                }
            }
        }

        // #QI2 — live index introspection listener (dev mode only).
        // The /_gina/indexes endpoint emits this event; the connector responds
        // with live index data from INFORMATION_SCHEMA, updating _knownIndexes
        // so all subsequent QI entries benefit automatically.
        if (envIsDev) {
            process.on('inspector#indexes', function(_cb) {
                if (_liveIntrospected) {
                    return _cb(null, 'mysql', infos.database, _knownIndexes);
                }
                try {
                    // #QI Phase C.2 — capture per-index columns too: STATISTICS has
                    // one row per index column; SEQ_IN_INDEX is the leftmost-first order.
                    conn.execute(
                        'SELECT TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE'
                        + ' FROM INFORMATION_SCHEMA.STATISTICS'
                        + ' WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX',
                        [infos.database],
                        firstAnswer(function(err, rows) {
                            if (err) return _cb(err, 'mysql', infos.database, _knownIndexes);
                            var map = {};
                            for (var r = 0, rLen = rows.length; r < rLen; r++) {
                                var tbl = rows[r].TABLE_NAME.toLowerCase();
                                var idx = rows[r].INDEX_NAME;
                                if (!map[tbl]) map[tbl] = [];
                                // Find-or-create the index entry, then append this
                                // row's column (rows arrive in SEQ_IN_INDEX order).
                                var entry = null;
                                for (var d = 0; d < map[tbl].length; d++) {
                                    if (map[tbl][d].name === idx) { entry = map[tbl][d]; break; }
                                }
                                if (!entry) {
                                    entry = { name: idx, primary: idx === 'PRIMARY', columns: [] };
                                    map[tbl].push(entry);
                                }
                                // COLUMN_NAME is null for functional key parts (MySQL 8+) —
                                // skip those; a bare-name coverage match can't apply.
                                var _col = rows[r].COLUMN_NAME;
                                if (_col) {
                                    _col = String(_col).toLowerCase();
                                    if (entry.columns.indexOf(_col) === -1) entry.columns.push(_col);
                                }
                            }
                            // Merge live data into _knownIndexes (live wins)
                            if (_knownIndexes === null) _knownIndexes = {};
                            var tables = Object.keys(map);
                            for (var i = 0; i < tables.length; i++) {
                                _knownIndexes[tables[i]] = map[tables[i]];
                            }
                            _liveIntrospected = true;
                            _cb(null, 'mysql', infos.database, _knownIndexes);
                        })
                    );
                } catch (e) {
                    _cb(e, 'mysql', infos.database, _knownIndexes);
                }
            });
        }

        return entities;
    };


    // -------------------------------------------------------------------------
    // loadSQL — walk the sql/ entry (directory per entity or flat file)
    // -------------------------------------------------------------------------
    var loadSQL = function(entities, conn, sqlPath) {
        var stat = fs.statSync(sqlPath);

        if (stat.isDirectory()) {
            // sql/<EntityName>/methodName.sql
            var arr        = sqlPath.split(/\//g);
            var entityName = arr[arr.length - 1];
            entityName = entityName.charAt(0).toUpperCase() + entityName.slice(1);

            var sqlFiles = fs.readdirSync(sqlPath);
            for (var f = 0, fLen = sqlFiles.length; f < fLen; f++) {
                if ( /^\./.test(sqlFiles[f]) || !/\.sql$/i.test(sqlFiles[f]) ) continue;
                readSQL(entities, conn, entityName, _(sqlPath + '/' + sqlFiles[f], true));
            }
        } else {
            // flat file: <EntityName>_<methodName>.sql
            readSQL(entities, conn, null, sqlPath);
        }
    };


    // -------------------------------------------------------------------------
    // readSQL — parse one .sql file and attach a method to the entity
    // -------------------------------------------------------------------------
    var readSQL = function(entities, conn, entityName, source) {
        var arr  = source.split(/\//g);
        var name = arr[arr.length - 1].replace(/\.sql$/i, '');

        // Infer entity from flat filename prefix when not given
        if (!entityName) {
            var parts = name.split('_');
            if (parts.length < 2) return;
            entityName = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
            name       = parts.slice(1).join('_');
        }

        if (!entities[entityName]) return;
        if (typeof entities[entityName].prototype[name] !== 'undefined') {
            // Own property = user code in the entity .js wins (designed intent).
            // Inherited name = the file is silently shadowed (e.g. gina's
            // Object.prototype count()) — warn so the skip is diagnosable (#B173).
            if ( !Object.prototype.hasOwnProperty.call(entities[entityName].prototype, name) ) {
                console.warn('[mysql] skipping query method \'' + name + '\' (' + source + '): the name is inherited on the ' + entityName + ' prototype chain (EventEmitter, entity base API, or gina\'s Object.prototype helpers like count()) — calls would run the inherited member instead. Rename the file, e.g. \'' + name + 'Rows.sql\'.');
            }
            return;
        }

        // ── Parse the SQL file ────────────────────────────────────────────────
        var rawSource = fs.readFileSync(source).toString();

        var returnType = null;
        var retMatch   = rawSource.match(/@return\s+\{([^}]+)\}/);
        if (retMatch) returnType = retMatch[1].trim().toLowerCase();

        var paramTypes = [];
        var ptMatches  = rawSource.match(/@param\s+\{([^}]+)\}/g);
        if (ptMatches) {
            for (var pt = 0; pt < ptMatches.length; pt++) {
                paramTypes.push(ptMatches[pt].match(/\{([^}]+)\}/)[1].trim().toLowerCase());
            }
        }

        // #SQL1 — state-machine stripper handles nested comments and
        // -- / // inside string literals correctly
        var queryString = sqlParser.stripComments(rawSource)
            .replace(/\s+/g, ' ')
            .trim();

        if (!queryString) return;

        var isSELECT = /^\s*SELECT\b/i.test(queryString);
        var trigger  = 'MySQL:' + entityName.toLowerCase() + '#' + name;

        // ── Helper: does mysql2's answer carry rows? ──────────────────────────
        //
        // #B1172 — ask the driver's answer, not the statement's first keyword.
        // mysql2 answers a statement that returns a result set with an array of
        // rows, and any other statement with a ResultSetHeader (it hands the
        // header when the server reports no columns). Several result sets at
        // once (a CALL) answer with an array of arrays: the leading-SELECT
        // keyword still decides there, and for an answer of neither shape.
        // ─────────────────────────────────────────────────────────────────────
        var returnsRows = function(results) {
            if ( Array.isArray(results) ) {
                return ( results.length > 0 && Array.isArray(results[0]) ) ? isSELECT : true;
            }
            if ( results !== null && typeof(results) === 'object' ) {
                return false;
            }
            return isSELECT;
        };

        // ── Helper: coerce mysql2 result to the annotated return type ─────────
        //
        // Rows   → results is RowDataPacket[] (behaves like plain objects[])
        // Write  → results is ResultSetHeader { affectedRows, insertId, … }
        // ─────────────────────────────────────────────────────────────────────
        var coerce = function(results) {
            // was: if (isSELECT)
            if ( returnsRows(results) ) {
                var rows = results;

                if (returnType === 'object') {
                    return (rows.length > 0) ? rows[0] : null;
                }
                if (returnType === 'boolean') {
                    return rows.length > 0;
                }
                if (returnType === 'number' && /count\s*\(/i.test(queryString)) {
                    if (rows.length > 0 && typeof rows[0] === 'object') {
                        var keys = Object.keys(rows[0]);
                        return (keys.length > 0) ? rows[0][keys[0]] : 0;
                    }
                    return 0;
                }
                // {array} or no annotation — all rows, normalised to null when empty
                return rows.length > 0 ? rows : null;
            }

            // Write op
            if (returnType === 'boolean') return results.affectedRows > 0;
            if (returnType === 'number')  return results.affectedRows;
            // Default: normalised write result (mirrors SQLite semantics)
            return { changes: results.affectedRows, insertId: results.insertId };
        };

        // ── Entity method ─────────────────────────────────────────────────────
        entities[entityName].prototype[name] = function() {
            var args = Array.prototype.slice.call(arguments);
            var _mainCallback = null;

            // Trailing-function detection (util.promisify / explicit callback)
            if (typeof args[args.length - 1] === 'function') {
                _mainCallback = args.pop();
            }

            // Positional type casting from @param annotations
            for (var t = 0, tLen = paramTypes.length; t < tLen && t < args.length; t++) {
                switch (paramTypes[t]) {
                    case 'number':
                    case 'integer': args[t] = parseInt(args[t], 10);                          break;
                    case 'float':   args[t] = parseFloat(String(args[t]).replace(/,/, '.')); break;
                    case 'string':  args[t] = String(args[t]);                                break;
                }
            }

            if (envIsDev) {
                console.debug('[ ' + trigger + ' ] ' + queryString);
                if (args.length > 0) {
                    // #B350 — bound values redacted by default (count + types);
                    // `inspector.queries.captureValues` opts in to real values.
                    console.debug('[ ' + trigger + ' ] params: ' + (paramRedact.captureValues() ? JSON.stringify(args) : paramRedact.describeParams(args)));
                }
            }

            // ── QI — dev-mode query instrumentation ──────────────────────────
            var _devLog = null, _queryEntry = null;
            // #INS10 — capture during a prod instrumentation window too (not just dev mode).
            if (envIsDev || (process.gina && process.gina._inspectorWindowUntil > Date.now())) {
                var _alsStore = process.gina && process.gina._queryALS
                    ? process.gina._queryALS.getStore() : null;
                _devLog = _alsStore ? _alsStore._devQueryLog : null;
                if (_devLog) {
                    // #QI1 — resolve indexes from _knownIndexes map
                    // #QI Phase C — annotate per-index column coverage vs the WHERE filter
                    var _indexes = null;
                    // #QI Phase C.3 - emit table + whereColumns even without indexes.sql
                    var _tbl = sqlParser.extractTargetTable(queryString);
                    var _whereColumns = sqlParser.extractWhereColumns(queryString);
                    if (_knownIndexes !== null) {
                        var _tblIdx = (_tbl && _knownIndexes[_tbl]) ? _knownIndexes[_tbl] : [];
                        var _cov = sqlParser.annotateCoverage(_tblIdx, queryString);
                        _indexes = _cov.indexes;
                        _whereColumns = _cov.whereColumns;
                    }
                    _queryEntry = {
                        type        : 'MySQL',
                        trigger     : entityName.toLowerCase() + '#' + name,
                        statement   : String(queryString),
                        params      : args.length > 0 ? (paramRedact.captureValues() ? args.slice() : paramRedact.summarize(args)) : [],
                        durationMs  : 0,
                        resultCount : 0,
                        resultSize  : 0,
                        indexes     : _indexes,
                        whereColumns: _whereColumns,
                        table       : _tbl || null,
                        error       : null,
                        source      : source || '',
                        origin      : infos.bundle,
                        connector   : 'mysql'
                    };
                    _queryEntry._startMs = Date.now();
                    _devLog.push(_queryEntry);
                }
            }

            // ── Option B — native Promise with .onComplete() shim ─────────────
            //
            // mysql2 pool.execute() is natively async — no setTimeout(0) needed.
            // The Promise resolves inside the driver callback, giving callers the
            // same timing guarantees as the SQLite connector.
            // ─────────────────────────────────────────────────────────────────
            if (_mainCallback === null) {
                var _resolve, _reject, _internalData;

                var _promise = new Promise(function(resolve, reject) {
                    _resolve = resolve;
                    _reject  = reject;
                });

                _promise.onComplete = function(cb) {
                    _promise.then(
                        function()    { cb(null, _internalData); },
                        function(err) { cb(err); }
                    );
                    return _promise;
                };

                conn.execute(queryString, args, firstAnswer(function(err, results) {
                    if (_queryEntry) {
                        _queryEntry.durationMs = Date.now() - _queryEntry._startMs;
                        // _startMs is kept for the Flow tab timeline (#FI)
                    }
                    if (err) {
                        if (_queryEntry) _queryEntry.error = err.message || String(err);
                        err.message = '[ ' + source + ' ]\n' + err.message;
                        _reject(lib.connectorError.stamp(err));
                        return;
                    }
                    var raw = coerce(results);
                    if (_queryEntry) {
                        _queryEntry.resultCount = raw ? (Array.isArray(raw) ? raw.length : 1) : 0;
                        try { _queryEntry.resultSize = raw ? JSON.stringify(raw).length : 0; } catch(_e) { _queryEntry.resultSize = 0; }
                    }
                    _internalData = raw;
                    _resolve(raw);
                }));

                return _promise;

            } else {
                // Direct callback path (util.promisify or explicit callback)
                conn.execute(queryString, args, firstAnswer(function(err, results) {
                    if (_queryEntry) {
                        _queryEntry.durationMs = Date.now() - _queryEntry._startMs;
                    }
                    if (err) {
                        if (_queryEntry) _queryEntry.error = err.message || String(err);
                        err.message = '[ ' + source + ' ]\n' + err.message;
                        _mainCallback(lib.connectorError.stamp(err));
                        return;
                    }
                    var raw = coerce(results);
                    if (_queryEntry) {
                        _queryEntry.resultCount = raw ? (Array.isArray(raw) ? raw.length : 1) : 0;
                        try { _queryEntry.resultSize = raw ? JSON.stringify(raw).length : 0; } catch(_e) { _queryEntry.resultSize = 0; }
                    }
                    _mainCallback(null, raw);
                }));
            }
        };
    };


    return init(conn, infos);
}

module.exports = Mysql;
