/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

'use strict';

var fs       = require('fs');
var nodePath = require('path');

/**
 * How long, in ms, an entry whose file went away is looked for again (#B642): an editor puts the file back
 * within milliseconds, a deployment that deletes before it copies within seconds.
 * @constant {number}
 * @private
 */
var FOLLOW_MS = 10000;

/**
 * The delay, in ms, between two of those looks.
 * @constant {number}
 * @private
 */
var FOLLOW_EVERY_MS = 50;

/**
 * WatcherService — shared file-watch registry (#R1).
 *
 * Accepts registrations from two sources:
 *   1. User-defined entries loaded from `watchers.json` via `load()`.
 *   2. Framework internals (e.g. #M6 dev-mode hot-reload) via `register()`.
 *
 * Uses `fs.watch` for native, event-driven file change detection.
 * No polling — no drift. A watched file stays watched when it is replaced (an editor that saves by
 * renaming a new file over the old one), and a `change` entry is told of it (#B642).
 *
 * The framework starts WatcherService automatically on bundle startup (after
 * `server#started`) when `watchers.json` is present and non-empty. The running
 * instance is exposed as `gna.watcher` so user bundle code can attach listeners
 * or register additional entries in `onStarted`.
 *
 * @class WatcherService
 * @constructor
 *
 * @example <caption>Driven by watchers.json (framework-managed)</caption>
 * // src/<bundle>/config/watchers.json
 * // {
 * //   "app.json": { "event": "change" }
 * // }
 * //
 * // src/<bundle>/index.js
 * var myBundle = require('gina');
 *
 * myBundle.onStarted(function() {
 *     // gna.watcher is set by the framework once watchers.json has entries.
 *     if (gna.watcher) {
 *         gna.watcher.on('app.json', function(event, filePath) {
 *             console.info('[watcher] ' + filePath + ' changed');
 *         });
 *     }
 * });
 *
 * myBundle.start();
 *
 * @example <caption>Programmatic registration (no watchers.json required)</caption>
 * var myBundle = require('gina');
 *
 * myBundle.onStarted(function() {
 *     var WatcherService = lib.Watcher;
 *     var w = new WatcherService();
 *
 *     w.register('myconfig', '/abs/path/to/myconfig.json', { event: 'change' });
 *     w.on('myconfig', function(event, filePath) {
 *         console.info('myconfig.json changed — reload or act here');
 *     });
 *     w.start();
 * });
 *
 * myBundle.start();
 */
function WatcherService() {

    var self     = this;
    var _handles = {};  // name → fs.FSWatcher
    var _entries = {};  // name → { filePath, event, persistent, listeners[] }
    var _timers  = {};  // name → the timer of an entry whose file is away (#B642)


    /**
     * Calls the listeners of an entry. One that throws is reported and does not stop the next one.
     *
     * @inner
     * @private
     * @param {string} name    - Entry name
     * @param {string} fsEvent - The event the listeners receive: 'change' or 'rename'
     */
    var notify = function(name, fsEvent) {

        var entry = _entries[name], listeners = entry.listeners;
        for (var i = 0; i < listeners.length; i++) {
            try {
                listeners[i](fsEvent, entry.filePath);
            } catch (listenerErr) {
                console.error('[WatcherService] listener error for "' + name + '": ' + (listenerErr.stack || listenerErr));
            }
        }
    };


    /**
     * Opens the `fs.watch` handle of an entry whose path exists.
     *
     * @inner
     * @private
     * @param {string} name - Entry name
     * @returns {boolean} false, with a warning, when the path cannot be watched
     */
    var openHandle = function(name) {

        var entry = _entries[name], handle = null, isDirectory = false;
        try {
            isDirectory = fs.statSync(entry.filePath).isDirectory();
            handle = fs.watch(entry.filePath, { persistent: entry.persistent }, function onFsEvent(fsEvent) {

                if (_handles[name] !== handle) return; // a late event of a handle that was closed

                if (fsEvent === entry.event) {
                    notify(name, fsEvent);
                }
                // a directory keeps its handle when a file in it is replaced; a listener may have called stop()
                if (fsEvent === 'rename' && !isDirectory && _handles[name] === handle) {
                    follow(name);
                }
            });
        } catch (openErr) {
            console.warn('[WatcherService] could not watch "' + entry.filePath + '": ' + (openErr.message || openErr));
            return false;
        }

        handle.on('error', function(watchErr) {
            console.warn('[WatcherService] fs.watch error for "' + name + '": ' + (watchErr.message || watchErr));
        });

        _handles[name] = handle;
        return true;
    };


    /**
     * #B642 — keeps an entry on its PATH once the file it watches was moved, deleted or replaced.
     *
     * `fs.watch` follows the file, not its name: after a save that renames a new file over the watched one,
     * the handle hears nothing more, so the entry was dead until the next `start()`. The handle is opened
     * again at once, or when the file is back (an editor that moves the old file away first), for
     * `FOLLOW_MS` at most. A `change` entry is then told, since the path holds another file.
     *
     * @inner
     * @private
     * @param {string} name - Entry name; its handle is open
     */
    var follow = function(name) {

        var entry = _entries[name], until = Date.now() + FOLLOW_MS;

        try {
            _handles[name].close();
        } catch (closeErr) {
            // close errors are benign — handle may already be closed
        }
        delete _handles[name];

        (function attempt() {

            delete _timers[name];
            if (fs.existsSync(entry.filePath) && openHandle(name)) {
                if (entry.event === 'change') {
                    notify(name, 'change');
                }
                return;
            }
            if (Date.now() >= until) {
                console.debug('[WatcherService] gone, no longer watched: ' + entry.filePath);
                return;
            }
            _timers[name] = setTimeout(attempt, FOLLOW_EVERY_MS);
            if (!entry.persistent) {
                _timers[name].unref();
            }
        })();
    };


    /**
     * Register a file watcher entry.
     * Silently ignored if a watcher with the same name is already registered.
     *
     * @param {string}  name                     - Unique entry name (e.g. 'app.json')
     * @param {string}  filePath                 - Absolute path of the file to watch
     * @param {object}  [options]
     * @param {string}  [options.event='change']     - fs.watch event to filter: 'change' or 'rename'
     * @param {boolean} [options.persistent=false]   - Whether to keep the process alive while watching
     *
     * @example
     * w.register('myconfig', '/abs/path/to/myconfig.json');
     * w.register('schema',   '/abs/path/to/schema.json', { event: 'rename' });
     */
    self.register = function(name, filePath, options) {

        if (_handles[name] || _entries[name]) {
            return;
        }

        options = options || {};
        _entries[name] = {
            filePath   : filePath,
            event      : options.event      || 'change',
            persistent : options.persistent || false,
            listeners  : []
        };
    };


    /**
     * Attach a listener to a registered watcher entry.
     * The listener is called with `(event, filePath)` when the watched file changes.
     * Silently ignored if no entry with the given name exists.
     *
     * @param {string}   name     - Entry name (must have been registered first)
     * @param {function} listener - `function(event, filePath)`
     *
     * @example
     * w.on('app.json', function(event, filePath) {
     *     console.info('app.json changed — reloading config');
     * });
     */
    self.on = function(name, listener) {

        if (!_entries[name]) return;
        _entries[name].listeners.push(listener);
    };


    /**
     * Populate watcher entries from a `watchers.json` config object.
     * Called by the framework from `gna.js` `onStarted`. Paths in `watchersConf`
     * are resolved relative to `basePath` (the bundle's config directory).
     *
     * `$schema` keys are automatically skipped.
     *
     * @param {string} basePath     - Base directory for resolving relative file paths
     * @param {object} watchersConf - Parsed `watchers.json` content:
     *                                `{ 'filename': { event?, persistent? } }`
     *
     * @example
     * // equivalent to what gna.js does automatically on startup
     * var conf = requireJSON('/path/to/bundle/config/watchers.json');
     * w.load('/path/to/bundle/config', conf);
     */
    self.load = function(basePath, watchersConf) {

        if (!watchersConf || typeof watchersConf !== 'object') return;

        Object.keys(watchersConf).forEach(function(key) {

            // skip JSON schema annotations
            if (key.charAt(0) === '$') return;

            var entry    = watchersConf[key] || {};
            var filePath = nodePath.resolve(basePath, key);

            self.register(key, filePath, {
                event      : entry.event      || 'change',
                persistent : entry.persistent || false
            });
        });
    };


    /**
     * Open `fs.watch` handles for all registered entries.
     * Entries whose file does not exist at start time are silently skipped —
     * they will not be watched until `start()` is called again.
     */
    self.start = function() {

        Object.keys(_entries).forEach(function(name) {

            if (_handles[name] || _timers[name]) return;  // already watching, or looking for its file

            var filePath = _entries[name].filePath;
            if (!fs.existsSync(filePath)) {
                console.debug('[WatcherService] skipping non-existent path: ' + filePath);
                return;
            }

            if (openHandle(name)) {
                console.debug('[WatcherService] watching: ' + filePath);
            }
        });
    };


    /**
     * Close all active `fs.watch` handles.
     * Registered entries and their listeners are preserved — `start()` can be called again.
     */
    self.stop = function() {

        Object.keys(_timers).forEach(function(name) {
            clearTimeout(_timers[name]);
            delete _timers[name];
        });

        Object.keys(_handles).forEach(function(name) {
            try {
                _handles[name].close();
            } catch (closeErr) {
                // close errors are benign — handle may already be closed
            }
            delete _handles[name];
        });
    };


    /**
     * Return the names of all currently active (open) watchers.
     *
     * @returns {string[]}
     */
    self.active = function() {
        return Object.keys(_handles);
    };


    /**
     * Return the names of all registered entries (started or not).
     *
     * @returns {string[]}
     */
    self.registered = function() {
        return Object.keys(_entries);
    };

}

module.exports = WatcherService;
