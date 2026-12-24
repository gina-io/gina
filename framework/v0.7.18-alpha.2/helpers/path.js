/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

var fs          = require('fs');
var util        = require('util');
var Events      = require('events');
var Path        = require('path');
var execSync    = require('child_process').execSync;

var merge       = require('./../lib/merge');
var console     = require('./../lib/logger');

var ContextHelper = require('./context');
// replaced: per-operation emitters are now created inside mkdir(), cp(), mv() and rm()
// instead of sharing a single module-level emitter that accumulated orphaned listeners.


/**
 * PathHelper
 *
 * Provides cross-platform path normalisation and async file-system operations
 * (`mkdir`, `cp`, `mv`, `rm`). Injects the global `_()` constructor on first load.
 *
 * @class
 * @constructor
 * @this {PathHelper}
 *
 * @package     Gina.Lib.Helpers
 * @author      Rhinzostone <contact@gina.io>
 * @api public
 *
 * TODO - Put debug logs
 */

function PathHelper() {

    // No path registry is kept (#B703). helpers/index.js calls PathHelper() without `new`,
    // so `this` here is the global object: the former `this.paths = []` was `global.paths`,
    // into which every `_()` pushed each distinct normalized path for the process lifetime
    // (two per distinct URL through the output cache's file paths) and which every `_()`
    // and every toString() scanned with indexOf — memory and per-call CPU growing with the
    // number of distinct paths ever seen. Nothing read it: each lookup returned the entry
    // equal to the value it searched for.
    var _this = this;

    /**
     * Normalise a path string, or construct a PathObject.
     *
     * The return type is decided by `new`, not by the path and not by `force`.
     * Called as a plain function, `_(path)` resolves platform separators and
     * optional `$HOME` / `~` expansion and returns a normalised **string**.
     * Called with `new`, `new _(path)` returns a **PathObject** carrying the file
     * helpers (`existsSync()`, `mkdirSync()`, `mkdir()`, `cp()`, `mv()`, `rm()`).
     *
     * Injected as a global by `PathHelper` — do not import directly.
     *
     * @global
     * @function _
     *
     * @param {string}  path    - Path to convert
     * @param {boolean} [force] - Windows only, and only for the string form:
     *                              keep back-slashes instead of normalising to
     *                              forward slashes. It does NOT bypass PathObject
     *                              construction — `new _(p, true)` still returns a
     *                              PathObject, which ignores the flag.
     *
     * @returns {string|object} A normalised string when called as a function; a
     *                          PathObject when called with `new`
     *
     * @see PathHelper
     */
    _ = function(path, force) {

        if ( typeof(path) == 'undefined' || !path || path == '' || path.length <=2 ) {
            throw new Error('This source cannot be used: `'+ path +'`')
        }

        // $HOME detection
        if ( /^\~/.test(path) ) {
            var homedir = null;
            try {
                homedir = execSync('echo $HOME').toString().replace(/(\r|\n)$/g, '');
            } catch (err) {
                throw err
            }

            path = path.replace(/^\~/, homedir);
        }

        if ( typeof(force) == undefined) {
            force = _this.force = false
        }
        // Attention : _('/my/path/../folder/file.ext') will output -> /my/folder/file.ext
        path = Path.normalize(path);
        var isConstructor = false;
        if (
            this instanceof _ // <- You could use arguments.callee instead of _ here,
            // except in in EcmaScript 5 strict mode.
            && !this.previouslyConstructedBy_) {
            isConstructor = true;
            this.previouslyConstructedBy_ = true
        }

        if ( typeof(path) != 'undefined' && path != '' ) {

            if (isConstructor) {
                //console.debug("creating path record: ", path, isConstructor );
                this.path = path;
                if (process.platform == "win32") {
                    //In case of mixed slashes.
                    this.value = path.replace(/\\/g, "/");// Make it unix like.
                    this.isWindowsStyle = true;
                    this.key = path;
                } else {
                    //console.debug("linux style");
                    //we don't want empty spaces
                    this.value = path.replace(/\\/g, "/");
                    this.key = path;
                }
                return this

            } else {
                //Means that we are not in an object context.
                if (process.platform == "win32") {
                    //path = path.replace(/\//g, "\\");
                    if (force)
                        path = path.replace(/\//g, "\\");//Keep it or convert to Win32
                    else
                        path = path.replace(/\\/g, "/");// Make it unix like.
                } else {
                    path = path.replace(/\\/g, "/");
                }

                return path
            }
        }
        return null
    };


    _.prototype.sep = Path.sep;
    _.prototype.start = (process.platform != "win32") ? "/" : "";

    /**
     * _.toString() Convert path object to string
     *
     * The unix-style value everywhere but win32, where the back-slash form is
     * returned. Derived from the object's own value alone — no process-wide path
     * registry is consulted (#B703).
     *
     * @returns {String} path
     *
     * @example
     * var myPathObj = new _("/my/path/string");
     * myPathObj.toString(); // '/my/path/string' ('\\my\\path\\string' on win32)
     * */
    _.prototype.toString = function() {
        return (process.platform != "win32") ? toUnixStyle(this) : toWin32Style(this)
    }

    /**
     * _.toArray() Convert path object to array
     * @returns {Array} path
     *
     * Usage:
     * var myPathObj = new _("my/path/string");
     *
     * Then
     * myPathObj.toArray()
     * */
    _.prototype.toArray = function() {
        var self = this;
        var arr = toArray(self);

        arr.first = function() {
            return arr[0];
        }

        arr.index = function(i) {
            if ( typeof(arr[i]) != 'undefined' )
                return arr[i];
            else
                return undefined;
        }

        arr.last = function() {
            return arr[arr.length-1]
        };

        return arr
    }

    var toArray = function(self) {
        // #B1234 — on `/` only: a folder name may hold a `,` or a `;`
        // var reg = new RegExp(/[,;/]/g);
        var reg = new RegExp(/\//g);
        //Last replace just in case. I hate Windows.
        //The first element will be the letter of the drive. Windows only.
        return (typeof(self.isWindowsStyle) != "undefined" && self.isWindowsStyle == true)
            ? self.value.replace(/\\/g, "/").split(reg)
            : self.value.replace(/\\/g, "/").split(reg).splice(1);
    }

    var stringPathToArray = function(path) {
        if ( typeof(path) == 'undefined' || typeof(path) != 'string') {
            console.warn('Path.stringPathToArray(path): path is empty or wrong type.');
            return undefined
        }
        // var reg = new RegExp(/[,;/]/g);
        var reg = new RegExp(/\//g);
        var isWindowsStyle = (process.platform == "win32") ? true : false;

        var arr = (isWindowsStyle)
            ? path.replace(/\\/g, "/").split(reg)
            : path.replace(/\\/g, "/").split(reg).splice(1);

        arr.first = function() {
            return arr[0]
        }

        arr.index = function(i) {
            if ( typeof(arr[i]) != 'undefined')
                return arr[i];
            else
                return undefined;
        }

        arr.last = function() {
            return arr[arr.length-1]
        };

        return arr
    }

    var cleanSlashes = function(self) {
        var path = self.value;
        var a = toArray(self);
        if (a[a.length-1] == '') {
            a.splice(a.length-1, 1);
            self.value = self.start + a.join(Path.sep)
        }
        return self
    }

    var isDirectory = function(value) {
        try {
            if ( fs.lstatSync(value).isDirectory() && !fs.lstatSync(value).isSymbolicLink() ) {
                return true
            }
        } catch (dirErr) {}

        return false;
    }
    _.prototype.isDirectory = function() {
        return isDirectory(this.value)
    }

    var isSymlinkSync = function(value) {
        try {
            if ( fs.lstatSync(value).isSymbolicLink() ) {
                return true
            }
        } catch (linkErr) {}

        return false;
    }
    _.prototype.isSymlinkSync = function() {
        return isSymlinkSync(this.value)
    }

    _.prototype.getSymlinkSourceSync = function() {
        if ( !isSymlinkSync(this.value) ) {
            throw new Error('Path `'+ this.value +'` is not a symbolic link !')
        }
        return fs.readlinkSync(this.value)
    }

    var existsSync = function(value) {
        if ( typeof(fs.accessSync) != 'undefined' ) {
            try {
                fs.accessSync(value, fs.constants.F_OK);
                return true;
            } catch (err) {
                // to handle symlinks
                try {
                    if ( fs.lstatSync(value).isSymbolicLink() ) {
                        return true
                    }
                } catch (linkErr) {}

                return false;
            }

        } else { // support for old version of nodejs
            return fs.existsSync(value);
        }
    }
    _.prototype.existsSync = function() {
        return existsSync(this.value);
    }


    var exists = function(value, callback) {
        if ( typeof(fs.access) != 'undefined' ) {
            fs.access(value, fs.constants.F_OK, (err) => {
                // to handle symlinks
                try {
                    if ( fs.lstatSync(value).isSymbolicLink() ) {
                        return callback(true)
                    }
                } catch (linkErr) {}

                callback( (err) ? false: true )
            });
        } else { // support for old version of nodejs
            fs.exists(value, function(found) {
                callback(found)
            })
        }
    }
    _.prototype.exists = function(callback) {
        exists(this.value, callback);
    }

    _.prototype.isWritableSync = function() {

        if ( typeof(fs.accessSync) != 'undefined' ) {
            try {
                fs.accessSync(this.value, fs.constants.W_OK);
                return true
            } catch (err) {
                return false
            }
        } else { // support for old version of nodejs
            var canWrite = false
            try {
                canWrite = (fs.statSync(this.value).mode & (fs.constants.S_IRUSR | fs.constants.S_IRGRP | fs.constants.S_IROTH));
            } catch (err) {
                canWrite = false
            }
            return canWrite
        }
    }

    _.prototype.isWritable = function(callback) {
        if ( typeof(fs.access) != 'undefined' ) {
            fs.access(this.value, fs.constants.F_OK, (err) => {
                callback( (err) ? false: true )
            });
        } else { // support for old version of nodejs
            fs.stat(this.value, function(err, stats) {
                var canWrite = false;
                if (!err && stats.mode & (fs.constants.S_IRUSR | fs.constants.S_IRGRP | fs.constants.S_IROTH)) {
                    canWrite = true;
                }
                callback( canWrite )
            })
        }
    }

    /**
     * Check if a file is present under a certain dir
     *
     * */
    _.prototype.hasFile = function(search, callback) {
        var self = this;
        var p = self.value;
        fs.lstat(p, function(err, stats) {
            if (err) callback(err);

            if ( !stats.isDirectory() ) {
                callback(new Error(p +' is not a directory'))
            } else {
                fs.readdir(p, function(err, files) {
                    for(var f=0; f<files.length; ++f) {
                        if (search == files[f]) {
                            callback(false, true)
                            break
                        }
                    }
                })
            }
        })
    }

    /**
     * _.mkdirSync() Create a folder recursively
     *      if doesn't exists,
     *
     *      return
     *          err string if failed
     *          else return instance
     *
     * @param {string} permission Folder permission
     * */
    _.prototype.mkdirSync = function(permission, pathArr) {

        if ( existsSync(this.value) ) {
            return this // always return the instance for sync
        }
        cleanSlashes(this);

        //by default.
        if ( typeof(permission) == 'undefined' ) {
            permission = 0775
        }

        if ( typeof(pathArr) == 'undefined' ) {
            pathArr = toArray(this)
        }

        try {
            mkdirSync(this, permission, pathArr, 0);
            return this // always return the instance for sync
        } catch (err) {
            return err // it has to be thrown clean to be "instanceof Error"
        }
    }

    var mkdirSync = function(self, permission, pathArr, i, path) {

        var addFolder = function(self, permission, pathArr, i, path) {
            try {
                fs.mkdirSync(path, permission);
                mkdirSync(self, permission, pathArr, i, path)
            } catch (err) {
                if ( typeof(console.debug) != 'undefined' ) {
                    console.debug(err.stack); // always keep trace of the original stack
                }
                throw new Error(err.message)
            }
        };

        if (i+1 < pathArr.length) {

            if ( typeof(path) == 'undefined') {
                path =   self.start + pathArr[0]
            } else {
                ++i;
                path += '/' + pathArr[i]
            }

            if ( !existsSync(path) ) {
                addFolder(self, permission, pathArr, i, path)
            } else {
                mkdirSync(self, permission, pathArr, i, path)
            }
        } else {
            return
        }
    }

    /**
     * _.mkdir() Create a folder if doesn't exists, else return path
     *
     * A failure reaches the callback (#B1048). A concurrent mkdir of the same path is
     * not a failure.
     *
     * @param {string} permission Folder permission
     * @callback callback
     * */
    _.prototype.mkdir = function(permission, callback) {
        if ( typeof(permission) == "function") {
            callback = permission;
            permission = 0775
        }
        var self = this;
        self = cleanSlashes(self);

        //Enter dir & start rm.
        exists(self.value, function(found) {
            if (found) {
                callback(false, self.value)
            } else {
                var p = self.value;

                mkdir(self)
                    .onComplete( function(err, path){
                        //Avoid collisions.
                        if (err) {
                            console.warn("[Path::mkdir()] Potential concurent writes", err);
                            // process.exit(1)
                        }

                        // #B1048 — was also gated on `p == path`, and a failure carries no path:
                        // a failed mkdir never called back.
                        if ( typeof(callback) != 'undefined' && typeof(self.created) == 'undefined' ) {
                            if (typeof(callback) != 'undefined') {
                                callback(err, path)
                            } else if ( typeof(console.debug) != 'undefined' ) {
                                console.debug("no callback defined for mkdir ", path)
                            }
                        }

                    })
            }//EO exists.
        })
    }

    var mkdirEnd = function(e, self, err, path) {
        if (!err) {
            e.emit('mkdir#complete#'+self.value, false, path)
        } else {
            e.emit('mkdir#complete#'+self.value, err, path)
        }
    }

    var mkdir = function(self, permission, pathArr, i, path, e) {
        // Per-call emitter — created on first (non-recursive) call, threaded through recursion.
        if (!e) e = new Events.EventEmitter();

        var addFolder = function(self, permission, pathArr, i, path) {

            fs.mkdir(path,  function(err){
                // #B1048 — EEXIST: a concurrent mkdir of the same path got there first
                if ( !err || err.code == 'EEXIST' ) {
                    mkdir(self, permission, pathArr, i, path, e)
                } else {
                    mkdirEnd(e, self, err)
                }
            })
        };

        //by default.
        if ( typeof(permission) == 'undefined' ) {
            permission = 0775
        }

        if ( typeof(pathArr) == 'undefined' ) {
            pathArr = toArray(self)
        }

        if ( typeof(i) == 'undefined' ) {
            i = 0
        }

        if (i+1 < pathArr.length) {

            if ( typeof(path) == 'undefined') {
                path =   self.start + pathArr[0]
            } else {
                ++i;
                path += '/' + pathArr[i]
            }

            exists(path, function(found) {
                if (!found) {
                    addFolder(self, permission, pathArr, i, path)
                } else {
                    mkdir(self, permission, pathArr, i, path, e)
                }
            })
        } else {
            //console.debug("calling end on ", self.value);
            mkdirEnd(e, self, false, path)
        }
        return {
            /**
             * Complete event
             * @event mkdir#onComplete
             * */
            onComplete : function(callback) {
                //console.debug("listeners ", e.listeners('mkdir#complete') );
                //We want it once for the object path.
                e.once('mkdir#complete#'+self.value, function(err, path) {

                    if (err) {
                        console.error(err.stack)
                    }
                    callback(err, path)
                })
            }
        }
    }

    /**
     * symlinkSync
     *
     * @param {string} source
     * @param {string} destination
     * @param {string} type - Only available from node v12.0.0 & only available on Windows and ignored on other platforms
     */
     var symlinkSync = function(source, destination, type) {
        // About junstion for windows (only):
        // reminders: creating a symbolic link requires special privilege (by default, only available to elevated processes) whereas creating a junction only requires access to the file system.
        // https://docs.microsoft.com/en-us/sysinternals/downloads/junction
        // https://superuser.com/questions/343074/directory-junction-vs-directory-symbolic-link
        if ( !existsSync(source) ) {
            throw new Error('Cannot complete symlinkSync from `'+ source +'`: the path does not exist.');
        }
        var nodeVersion = process.version.replace(/v/, '').split(/\./g)[0];

        if (
            process.platform == "win32"
            && ~~nodeVersion >= 12
            && typeof(type) == 'undefined'
            ||
            process.platform == "win32"
            && ~~nodeVersion >= 12
            && !type
            ||
            process.platform == "win32"
            && ~~nodeVersion >= 12
            && type == ''
        ) {
            // check source type
            if ( fs.lstatSync( source ).isDirectory() ) {
                type = 'dir';
            }
            else {
                type = 'file'
            }
        }

        if (
            process.platform == "win32"
            && ~~nodeVersion >= 12
            && typeof(type) != 'undefined'
            && type != 'null'
            && type != ''
        ) { // can use type

            if ( ['dir', 'file', 'junction'].indexOf(type) < 0 ) {
                throw new Error('Wrong symlink type: '+ type);
            }
        }

        fs.symlinkSync(source, destination, type);
    }
    _.prototype.symlinkSync = function(destination, type) {
        var self = this;
        var source = self.value;

        // if ( !existsSync(source) ) {
        //     throw new Error('Cannot complete symlink from `'+ source +'`: the path does not exist.');
        // }
        symlinkSync(source, destination, type);

    }

    _.prototype.renameSync = function(destination) {
        var self = this;
        var source = self.value;

        if ( !existsSync(source) ) {
            throw new Error('Cannot complete rename from `'+ source +'`: the path does not exist.');
        }

        try {
            fs.renameSync(source, destination);
        } catch (err) {
            throw err
        }
    }

    /**
     * Reports whether `linkPath` is an existing symbolic link that already
     * resolves to `source`. Never throws: any read failure (nothing at the
     * path, a non-link, a permission error) reads as `false`.
     *
     * A relative link text is resolved against the link's own directory before
     * comparison, mirroring how the filesystem itself resolves it.
     *
     * @private
     *
     * @param {string} linkPath - Candidate symlink path
     * @param {string} source - Intended link target
     *
     * @returns {boolean} true when the link exists and points at `source`
     */
    var isSymlinkResolvingTo = function(linkPath, source) {
        var currentTarget = null;
        try {
            currentTarget = fs.readlinkSync(linkPath)
        } catch (readErr) {
            // nothing there, or not a symlink — either way it does not resolve to source
            return false
        }
        if (currentTarget === source) {
            return true
        }
        return Path.resolve(Path.dirname(linkPath), currentTarget) === Path.resolve(source)
    }

    /**
     * Ensures `destination` is a symbolic link pointing at `source`, without
     * ever leaving a window where the destination name is absent.
     *
     * Boot-time mounts used to unlink-then-recreate their links on every
     * (re)start; with several processes sharing one project tree (e.g. replicas
     * on a POSIX network filesystem) the two-step rewrite let a sibling observe
     * — or collide on — a missing name (#B381). This helper is idempotent and
     * atomic instead:
     *
     *   1. When the link already resolves to `source` (and `source` exists),
     *      nothing is written at all.
     *   2. Otherwise the link is created under a unique sibling name in the
     *      SAME directory and published over `destination` with
     *      `fs.renameSync()` — rename(2) replaces atomically on POSIX, so
     *      concurrent creators cannot collide and readers never see the name
     *      vanish.
     *   3. If the write still fails (e.g. EEXIST, or a transient EIO from a
     *      contended network filesystem), the failure is accepted as success
     *      ONLY when the destination now resolves to `source` — a concurrent
     *      process published the identical link. Anything else re-throws.
     *
     * A destination occupied by a real (non-link) directory is NOT silently
     * destroyed — the rename fails and the error surfaces to the caller.
     *
     * @private
     *
     * @param {string} source - Path the link must point at (must exist)
     * @param {string} destination - Symlink path to create or repair
     * @param {string} [type] - Windows-only symlink type: 'dir', 'file' or 'junction' (ignored elsewhere)
     *
     * @returns {string} One of 'kept', 'created', 'replaced' or 'concurrent'
     */
    var ensureSymlinkSync = function(source, destination, type) {
        if ( isSymlinkResolvingTo(destination, source) && existsSync(source) ) {
            // Already correct: skipping the rewrite is what removes the
            // steady-state contention — N processes × M bundles of
            // unlink/create pairs collapse to zero writes.
            return 'kept'
        }

        var existed = existsSync(destination);
        // Unique sibling in the same directory, so the rename below stays on
        // one filesystem and rename(2) keeps its atomic-replace guarantee.
        var _tmpLink = destination + '.gina-tmp-'+ process.pid +'-'+ process.hrtime.bigint();
        try {
            symlinkSync(source, _tmpLink, type);
            fs.renameSync(_tmpLink, destination);
        } catch (linkErr) {
            try {
                fs.unlinkSync(_tmpLink)
            } catch (cleanupErr) {}

            if ( isSymlinkResolvingTo(destination, source) && existsSync(source) ) {
                // A concurrent process just published the very link we wanted —
                // the outcome is correct, so the collision is not an error.
                return 'concurrent'
            }
            throw linkErr
        }
        return (existed) ? 'replaced' : 'created'
    }
    /**
     * Ensure the path held by this PathObject is symlinked at `destination`,
     * idempotently and atomically: a link that already resolves to this path
     * is kept untouched, a wrong or missing one is published atomically via a
     * temp sibling + rename, and a concurrent identical creator is treated as
     * success (#B381).
     *
     * The PathObject's value is the link SOURCE; `destination` is the link
     * name to create — the same convention as `symlinkSync()`.
     *
     * @param {string} destination - Symlink path to create or repair
     * @param {string} [type] - Windows-only symlink type: 'dir', 'file' or 'junction' (ignored elsewhere)
     *
     * @returns {string} One of 'kept', 'created', 'replaced' or 'concurrent'
     *
     * @example
     * // mount a built release into a project's bundles directory
     * new _('/releases/some-bundle/prod').ensureSymlinkSync('/bundles/some-bundle');
     */
    _.prototype.ensureSymlinkSync = function(destination, type) {
        return ensureSymlinkSync(this.value, destination, type)
    }


    /**
     * copy, file or entire folder
     *
     * Usage:
     * Need object context
     *
     *  var sourceToCopy = new _(stringPath);
     *  var target = _(stringPath);
     *
     *  sourceToCopy.cp(target, function(err, destination){
     *
     *  })
     *
     * @param {string} target
     * @param {array} [ excluded ] - Excluded list
     *
     * @callback callback
     * @param {boolean|Error} errResponse - `false` on success, an `Error` on
     *      failure (#B227 — was a plain string on stream-copy failures). Copying a
     *      folder, the walk copies all it can and reports its first failure at the
     *      end (#B1047). A target that already is the source is a no-op (#B1046). A
     *      folder onto a folder that holds it, or into itself unless `excluded` leaves
     *      the destination out, is refused before anything is written: an `Error` coded
     *      `EINVAL` (#B1050).
     * @param {string} [pathResponse]
     *
     * @example
     *  // copy a file, overwriting the destination atomically
     *  new _('/tmp/a.txt').cp('/tmp/b.txt', function(err, destination) {
     *      if (err) return console.error(err.stack);
     *      console.log('copied to ' + destination);
     *  });
     * */

    _.prototype.cp = function(target, excluded, cb) {

        if ( typeof(excluded) == 'function') {
            cb = excluded;
            excluded = undefined
        }

        if ( typeof(target) == 'undefined' || !target || target == '' || target.length <=2 ) {
            cb( new Error('This target cannot be used: `'+ target +'`'));
            return;
        }

        var self = this;
        //Enter dir & start rm.
        var p = self.value;
        //console.debug("starting copying ", p, " => ", target);

        // #B1046 — a folder copied onto itself was removed first (strategy 3C), then copied
        // from nothing: the callback reported a success and the folder was gone.
        if ( isSamePath(p, target) ) {
            process.nextTick(function() {
                cb(false, target)
            });
            return;
        }

        cp(p, target, excluded)
            .onComplete( function(err, destination, method) {
                cb(err, destination);
            });

    }

    var cp = function(source, destination, excluded) {
        // Per-call emitter — isolated to this copy operation to prevent cross-call interference.
        var e = new Events.EventEmitter();

        if ( !existsSync(source) ) {
            throw new Error('Cannot complete copy from `'+ source +'`: the path does not exist.');
        }

        /**
         * BO Targeting folder content
         * This only matters when copy is done Folder To Folder.
         *
         * TODO - Need to br [optimized] by not having to create new path object.
         * */
        var childElementsOnly = [], find;
        // ending char : / or \
        var s = new _(source).toUnixStyle();
        find = s.substring(s.length-1, 1);
        if ( find == '\/') {
            source = s.substring(0, s.length-1);
            childElementsOnly['source'] = true
        } else {
            source = s;
            childElementsOnly['source'] = false
        }

        // ending char : / or \
        var d = new _(destination).toUnixStyle();
        find = d.substring(d.length-1, 1);
        if ( find == '\/') {
            destination = d.substring(0, d.length-1);
            childElementsOnly['destination'] = true
        } else {
            destination = d;
            childElementsOnly['destination'] = false
        }
        /**
         * EO Targeting folder content
         * */

        //Define strategy.
        fs.lstat(source, function(err, stats) {
            // 1) File => Dir (add if exist else, throw error).
            // 2) File => File (create or replace if exists).
            // 3) Dir => Dir (create or replace if exists).

            if (err) {
                e.emit("cp#complete", err);
                return;
            }

            if ( stats.isSymbolicLink() ) {
                //console.debug('#1 ('+process.version+') Found symlink: '+ source,'\n', JSON.stringify(stats, null, 4));
                try {
                    symlinkSync(fs.realpathSync(source), destination);
                } catch (realPathError) {
                    e.emit("cp#complete", realPathError, destination);
                    return;
                }

                e.emit("cp#complete", err, destination)
            } else if ( !stats.isDirectory() ) {
                // 1) & 2) File => Dir (add if exist else, throw error).
                copyFileToFile(source, destination, 0, function(err) {
                    e.emit("cp#complete", err, destination)
                }, excluded)
            } else {
                /**
                 * 3) Dir => Dir (create or replace if exists).
                 *
                 *  [3.A] from dir/* to dir/* || dir/* to dir
                 *      - Using this method, you have to make sure
                 *        both source & destination exist
                 *      - If not, errors will be thrown.
                 *  [3.B] form from dir to dir/*
                 *  [3.C] from  dir to dir (override if exists) equals to mv()
                 *        when creating
                 */
                //console.debug("man..", childElementsOnly);
                var method = "3C", createDir;
                if (
                    childElementsOnly['source'] && childElementsOnly['destination'] ||
                    childElementsOnly['source'] && !childElementsOnly['destination']
                ) {
                    method = "3A";
                    //console.debug("....calling method ", method);

                    browseCopy(source, destination, excluded, function(err){
                        //console.debug("copy Dir/ to Dir/ && Dir/ to Dir done");
                        e.emit("cp#complete", err, destination, method)
                    })

                } else if (!childElementsOnly["source"] && childElementsOnly["destination"]) {
                    method = "3B";
                    //console.debug("....calling method ", method);
                    //Getting folder name.
                    var folder = new _(source).toArray().last();
                    destination += '/' + folder;

                    var target = new _(destination).mkdir( function(err, path) {
                        // #B1048 — no destination: copying nothing would read as a success
                        if (err) {
                            e.emit("cp#complete", err, destination, method);
                            return
                        }
                        browseCopy(source, path, excluded, function(err) {
                            //console.debug("copy Dir to Dir/ done");
                            e.emit("cp#complete", err, path, method)
                        })
                    })
                } else {
                    //3C.
                    // #B1050 — clearing a destination that holds the source destroyed both, and
                    // a folder copied into itself recursed until the path was too long. `excluded`
                    // can leave the destination out of the walk, so that form stays allowed.
                    var nested = false;
                    if ( isInsideFolder(source, destination) ) {
                        nested = 'cannot overwrite folder [ '+ destination +' ] with [ '+ source +' ]: it holds it'
                    } else if ( excluded == undefined && isInsideFolder(destination, source) ) {
                        nested = 'cannot copy folder [ '+ source +' ] into itself: [ '+ destination +' ]'
                    }
                    if (nested) {
                        var nestedErr = new Error('cp() - '+ nested);
                        nestedErr.code = 'EINVAL';
                        e.emit("cp#complete", nestedErr, destination, method);
                        return
                    }

                    var onRemoved = function(err, target) {
                        // err: 99% means that it doesn't exist. Well, we don't care do we ?.
                        if (!err) {

                            var isExcluded = false;
                            if ( typeof(source) != 'undefined' && excluded != undefined) {
                                var f, p = source.split('/');
                                f = p[p.length-1];
                                for (var r= 0; r<excluded.length; ++r) {
                                    if ( typeof(excluded[r]) == 'object' ) {
                                        if (excluded[r].test(f)) {
                                            isExcluded = true
                                        }
                                    } else if (f === excluded[r]) {
                                        isExcluded = true
                                    }
                                }
                            }
                            if (!isExcluded) {
                                target = new _(destination).mkdir( function(err, path) {
                                    // #B1048 — no destination: copying nothing would read as a success
                                    if (err) {
                                        e.emit("cp#complete", err, destination, method);
                                        return
                                    }

                                    browseCopy(source, path, excluded, function(err) {
                                        //console.debug("copy Dir to Dir done");
                                        //removed = true;
                                        destination = null;
                                        e.emit("cp#complete", err, path, method)
                                    })
                                })
                            } else {
                                var oldSource = source, oldDestination = destination;

                                source = source.split('/');
                                source = source.splice(0, source.length-1);
                                source = source.join('/');
                                destination = destination.split('/');
                                destination = destination.splice(0, destination.length-1);
                                destination = destination.join('/');

                                readContent(source, destination, function(_list, _listTo, readErr) {
                                    // #B1047
                                    if (readErr) {
                                        e.emit("cp#complete", readErr, oldDestination, method);
                                        return
                                    }
                                    var i = 0, list = [], listTo = [];
                                    _list = _list.splice(_list.indexOf(oldSource)+1);
                                    _listTo = _listTo.splice(_listTo.indexOf(oldDestination)+1);
                                    for (var p=0; p<_list.length; ++p) {

                                        list.push(_list[p]);
                                        listTo.push(_listTo[p])
                                    }

                                    browseCopy(list[i], listTo[i], excluded, function(err){
                                        e.emit("cp#complete", err, listTo[i], method);
                                        destination = null
                                    }, list, listTo, i)
                                })
                            }

                        } else {
                            // #B1047 — the destination could not be cleared, and the source is
                            // untouched. This ended the whole process.
                            // was: console.error("onRemoved error: som'was wrong ");
                            //      process.exit(1)
                            e.emit("cp#complete", err, destination, method)
                        }
                    };

                    var d = _(destination);
                    exists(d, function(found){
                        //console.debug("about to remove !! ", d, exists);
                        if (found) {
                            rm(d).onComplete( onRemoved )
                        } else {
                            onRemoved(false, d)
                        }
                    })
                }
//               console.error("Copy strategy 3C: Could not create directory for copy");
            }

        });//EO fs.lstat(source


        return {
            /**
             * Complete event
             * @event cp#onComplete
             * */
            onComplete : function(callback) {
                //We want it once for the object path.
                e.once('cp#complete', function(err, destination, method) {
                    if (err) {
                        console.error(err.stack)
                    }
                    if ( typeof(console.debug) != 'undefined' ) {
                        console.debug('cp() completed copy to: ', method);
                    }
                    callback(err, destination, method)
                })
            }
        }
//        this.onComplete = function(callback) {
//            //We want it once for the object path.
//            e.once('cp#complete', function(err, destination) {
//                if (err) {
//                    logger.error(
//                        'gina',
//                        'LIB:HELPERS:PATH:ERROR:7',
//                        err,
//                        __stack
//                    );
//                }
//                console.debug('cp() complete');
//                callback(err, destination)
//            })
//        };

        //return this
    }

    /**
     * List a folder's entries, as source and target paths, for the copy walk.
     *
     * @inner
     * @private
     * @param {string} source - Folder to read
     * @param {string} target - Folder the entries are copied to
     * @param {function} callback - Called with `(list, listTo)`, or `([], [], err)` when
     *      the read failed (#B1047)
     * @returns {void}
     */
    var readContent = function(source, target, callback) {
        fs.readdir(source, function(err, files) {
            var list = [], listTo = [];
            // #B1047 — `files` is undefined on a failed read: the throw below reached the process
            if (err) {
                return callback(list, listTo, err)
            }
            for (var i=0; i<files.length; ++i) {
                list[i]     = _(source +'/'+ files[i]);
                listTo[i]   = _(target +'/'+ files[i])
            }
            callback(list, listTo)
        })
    }

    /**
     * browse & copy
     *
     * @param {string} method
     * @param {string} sourceDir
     * @param {string} destinationDir
     * @param {array} [ excluded ]
     *
     * @callback callback
     *
     * @param {array} [list]
     * @param {array} [listTo]
     * @param {number} [i]
     * @param {Error} [walkErr] - First failure of the walk (#B1047): the walk still copies
     *      everything it can, as it always did, and reports this at its end, so `mv()`
     *      does not remove a source it could not copy in full.
     *
     * @private
     * */

    var end = function(callback, err) {
        callback(err);
    }

    var browseCopy = function(sourceDir, destinationDir, excluded, callback, list, listTo, i, walkErr) {
        list = ( typeof(list) != 'undefined' ) ? list : [];
        listTo = ( typeof(listTo) != 'undefined' ) ? listTo : [];
        i = ( typeof(i) != 'undefined' ) ? i : 0;

        //console.debug('[browseCopy]', list.length, i, sourceDir, destinationDir);
        if (
            sourceDir == undefined
            || sourceDir == ''
            || destinationDir == undefined
            || destinationDir == ''
        ) {
            var copyError = false;
            // is it the list the last file ?
            if (list.length != i) {
                copyError = new Error('cp() encountred a fatal error. You have to check your paths.\nSource: '+ sourceDir +'\nDestination: ' + destinationDir);
            }
            end(callback, walkErr || copyError);
        } else {
            fs.lstat(sourceDir, function(err, stats) {

                // #B1047 — `stats` is undefined on a failed lstat: the throw below reached the process
                if (err) {
                    ++i;
                    return browseCopy(list[i], listTo[i], excluded, callback, list, listTo, i, walkErr || err)
                }

                if ( stats.isSymbolicLink() ) {
                    //console.debug('real path: ', fs.realpathSync(list[i]));
                    //console.debug('#2 ('+process.version+') Found symlink: '+ sourceDir,'\n', JSON.stringify(stats, null, 4));
                    try {
                        symlinkSync(fs.realpathSync(list[i]), listTo[i]);
                    } catch (realPathError) {
                        // #B1047 — was rethrown from this async callback, to the process
                        walkErr = walkErr || realPathError;
                    }

                    ++i;
                    browseCopy(list[i], listTo[i], excluded, callback, list, listTo, i, walkErr)
                } else if ( stats.isDirectory() ) {

                    var isExcluded = false;
                    if ( typeof(sourceDir) != 'undefined' && excluded != undefined) {
                        var f, p = sourceDir.split('/');
                        f = p[p.length-1];
                        for (var r= 0; r<excluded.length; ++r) {
                            if ( typeof(excluded[r]) == 'object' ) {
                                if (excluded[r].test(f)) {
                                    isExcluded = true
                                }
                            } else if (f === excluded[r]) {
                                isExcluded = true
                            }
                        }
                    }

                    if (!isExcluded) {
                        if ( typeof(list[i]) == 'undefined' ) {
                            list[i] = sourceDir;
                            listTo[i] = destinationDir;
                        }

                        var createDir = new _(destinationDir);

                        createDir.mkdir( function(err, path) {
                            if (!err) {
                                readContent(sourceDir, destinationDir, function(_list, _listTo, readErr) {

                                    for (var p=0; p<_list.length; ++p) {
                                        list.push(_list[p]);
                                        listTo.push(_listTo[p])
                                    }
                                    ++i;
                                    browseCopy(list[i], listTo[i], excluded, callback, list, listTo, i, walkErr || readErr)
                                })
                            } else {
                                // #B1047 — was logged only, so the copy never completed
                                console.error(err);
                                ++i;
                                browseCopy(list[i], listTo[i], excluded, callback, list, listTo, i, walkErr || err)
                            }
                        })
                    }  else {
                        ++i;
                        browseCopy(list[i], listTo[i], excluded, callback, list, listTo, i, walkErr)
                    }

                } else {
                    copyFileToFile(sourceDir, destinationDir, i, function(err, file, i) {
                        // #B1047 — the error was dropped: the walk reported a success, and mv()
                        // then removed a source whose file it had not copied.
                        ++i;
                        browseCopy(list[i], listTo[i], excluded, callback, list, listTo, i, walkErr || err)
                    }, excluded)
                }
            })
        }


    }

    /**
     * Copy file to  file
     *
     * @param {string} source
     * @param {string} destination
     * @param {number} [i]
     * @param {Array} [excluded] - Filenames (strings) or RegExps to skip
     *
     * @callback callback
     * @param {boolean|Error} err - `false` on success, an `Error` with a string
     *                              `stack` on failure (was a plain string
     *                              pre-#B227; could lack `stack` on Bun, #B654)
     * @param {string} source
     * @param {number} i
     * */
    var copyFileToFile = function(source, destination, i, callback, excluded) {
        var isExcluded = false;
        if ( typeof(excluded) != 'undefined' && excluded != undefined) {
            var f, p = source.split('/');
            f = p[p.length-1];
            for (var r= 0; r<excluded.length; ++r) {
                if ( typeof(excluded[r]) == 'object' ) {
                    if (excluded[r].test(f)) {
                        isExcluded = true
                    }
                } else if (f === excluded[r]) {
                    isExcluded = true
                }
            }
        }


        if (!isExcluded) {
            fs.lstat(destination, function(err, stats) {

                //Means that nothing exists. Needs create.
                if (err) {
                    startCopy(source, destination, i, function(err, i) {
                        //TODO - log error.
                        callback(err, source, i)
                    })
                } else {

                    if ( stats.isDirectory() ) {
                        var str;
                        var path = '/'+ (str = source.split(/\//g))[str.length-1];
                        destination += path
                    }

                    // #B227 — no destination pre-delete: copyFile now stages to a
                    // temp sibling and publishes with an atomic rename, which
                    // replaces an existing destination only once the new content is
                    // fully written. The unlink below destroyed the previous content
                    // BEFORE the copy had succeeded (a 404/zero-byte window, and a
                    // copy failure after it left nothing at all) — and its own error
                    // was silently discarded.
                    // was:
                    // exists(destination, function(replaceFlag) {
                    //     if (replaceFlag) {
                    //         fs.unlink(destination, function(err) {
                    //             //TODO - log error.
                    //             startCopy(source, destination, i, function(err, i) {
                    //
                    //                 callback(err, source, i)
                    //             })
                    //         })
                    //     } else {
                    //         startCopy(source, destination, i, function(err, i) {
                    //             //TODO - log error.
                    //             callback(err, source, i)
                    //         })
                    //     }
                    // })
                    startCopy(source, destination, i, function(err, i) {
                        callback(err, source, i)
                    })
                }//EO if (err)
            })
        } else {
            callback(false, source, i)
        }

        var startCopy = function(source, destination, i, callback) {

            copyFile(source, destination, i, function(err, i) {
                if (err) {
                    console.error(err.stack)
                }
                callback(err, i)
            })
        }
    }

    /**
     * Copy one file's bytes — the writer behind `_.cp()` / `PathObject.mv()`
     *
     * #B227 — mirrors the #B223 `movefiles` rework: bytes land in a temp
     * sibling inside the destination's own directory (so the publish rename
     * is always same-filesystem, while the stream copy itself may cross
     * filesystems) and publish atomically via `renameSync`, so a reader can
     * never observe a truncated destination and a failed copy never destroys
     * the previous content.
     *
     * On failure the temp file is removed once its stream has closed, and only
     * then does the callback run (#B649): its open runs on a worker thread and
     * can create the file after the failure is reported.
     *
     * @inner
     * @param {string} source
     * @param {string} destination
     * @param {number} i - Caller's iteration cursor, passed back untouched
     *
     * @callback callback
     * @param {boolean|Error} err - `false` on success, an `Error` with a string
     *                              `stack` on failure (was a plain string
     *                              pre-#B227; could lack `stack` on Bun, #B654)
     * @param {number} i
     * */
    var copyFile = function(source, destination, i, callback) {

        var _tmpTarget  = destination + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
        var _settled    = false;
        // #B649 — true once the temp stream has closed: only then is its open (an
        // O_CREAT on a worker thread) known to be over, so only then does a reap
        // find the file that open may have created
        var _tmpClosed  = false;

        var sourceStream = fs.createReadStream(source);
        // #B227 — no direct write to the final name
        // was: var destinationStream = fs.createWriteStream(destination);
        var destinationStream = fs.createWriteStream(_tmpTarget);
        // #B649 — registered before the pipe's 'close' handler below, so the flag
        // is already set when that handler runs
        destinationStream.once('close', function() { _tmpClosed = true });

        var onCopyError = function(err) {
            if (_settled) return;
            _settled = true;
            try { destinationStream.destroy() } catch (_e) {}
            // #B227 — propagate a real Error (was a plain string, so callers
            // printing `err.stack` logged `undefined`); keep the historical
            // message prefix for log continuity
            if ( !(err instanceof Error) ) {
                err = new Error('Error on Path.cp(...): could not copy `'+ source +'` to `'+ destination +'`');
            }
            // #B654 — Bun (1.3, 1.4) reports stream errors as an Error with no
            // `stack` at all, and callers print `err.stack`: give it one, keeping
            // the error itself (its `code` and message)
            else if ( typeof(err.stack) != 'string' ) {
                try { Error.captureStackTrace(err) } catch (_e) {}
            }
            // #B649 — reap and settle only once the temp stream has closed. A source
            // that fails at open can be reported before the temp file's own open has
            // run, so checking for the file here could find nothing and leave the
            // file that open created a moment later on disk (destroy() only closes
            // the descriptor).
            // was: try { if ( fs.existsSync(_tmpTarget) ) fs.unlinkSync(_tmpTarget) } catch (_e) {}
            //      callback(err, i)
            var reapAndSettle = function() {
                try { fs.unlinkSync(_tmpTarget) } catch (_e) {} // ENOENT when the open never created it
                callback(err, i)
            };
            if (_tmpClosed) return reapAndSettle();
            destinationStream.once('close', reapAndSettle);
        };

        // #B227 — the source stream previously had NO error listener: an
        // unreadable/vanished source raised an unhandled 'error' event
        // (uncaughtException → process kill)
        sourceStream.on('error', onCopyError);

        sourceStream
            .pipe(destinationStream)
            .on('error', onCopyError)
            .on('close', function() {
                // 'close' also follows 'error' on an autoDestroyed stream — the
                // settled latch keeps a failed copy from settling the callback a
                // SECOND time as a success (the pre-fix shape did exactly that,
                // and in browseCopy's recursion each double-settle forked the
                // directory walk)
                if (_settled) return;
                try {
                    fs.renameSync(_tmpTarget, destination);
                } catch (err) {
                    return onCopyError(err)
                }
                callback(false, i)
            })
    }


    /**
     * move or rename, file or folder
     *
     * Implemented as `cp()` then `rm(source)` — the byte-writer is `copyFile`,
     * so the #B227 temp+rename semantics apply here too.
     *
     * @param {string} target
     *
     * Every call settles exactly once, whatever happens to the source meanwhile
     * (#B1045): the callback receives `false` or an `Error`, and with no callback
     * a failure is logged, never thrown. A source that another move or remove took
     * after this copy finished is not a failure: the copy is in place and the source
     * is gone. A target that already is the source is a no-op (#B1046), and so is a file
     * moved to the folder it already sits in; a rename that only changes the case renames.
     * A folder moved onto a folder that holds it, or into itself, is refused before anything
     * is written: an `Error` coded `EINVAL` (#B1050).
     *
     * @param {function} [callback]
     * @param {boolean|Error} callback.errResponse - `false` on success, an `Error`
     *      on failure (#B227 — was a plain string on stream-copy failures)
     *
     * @example
     *  new _('/tmp/staged.pdf').mv('/var/shared/final.pdf', function(err) {
     *      if (err) return console.error(err.stack);
     *  });
     * */

    _.prototype.mv = function(target, callback) {

        var self = this;
        //Enter dir & start rm.
        var p = self.value;
        // #B1045 — the one place a move settles. With no callback a failure used to be
        // thrown from this async callback, or to call `undefined`: either way it reached the
        // process, and proc.js ends a bundle on that.
        var settle = function(err) {
            if (err) {
                console.error(err);
            }
            if ( typeof(callback) == 'function' ) {
                callback(err)
            }
        };
        exists(p, function(found){
            if ( !found ) {
                return settle( new Error(' mv() - source [ '+p+' ] does not exists !') )
            }
            // #B1046 — copied onto itself and then removed, the file was gone
            if ( isSamePath(p, target) ) {
                if ( Path.resolve(p) === Path.resolve(target) ) {
                    return settle(false)
                }
                // Another name of one file. On a case-insensitive filesystem this is a rename
                // that only changes the case; rename(2) does it, and does nothing for a
                // symlinked parent or a hard link.
                return fs.rename(p, target, function(renameErr) {
                    settle(renameErr || false)
                })
            }
            // #B1046 — the copy takes a file to an existing folder under its own name: moved to
            // the folder it already sits in, it landed on itself and was then removed.
            if ( isSamePath(p, intoExistingFolder(p, target)) ) {
                return settle(false)
            }
            var moving;
            try {
                moving = mv(self, target);
            } catch (mvErr) {
                // #B1045 — cp() throws synchronously when the source went away after the
                // check above (another move or remove of it), and nothing could catch that
                // here but the process.
                return settle(mvErr)
            }
            // #B1045 — was also gated on `p == path`, which only ever repeated what err says
            moving.onComplete( function(err){
                settle(err)
            })
        })
    }

    /**
     * Where the copy puts a file whose target is an existing folder: under the file's own
     * name in it. Any other target is returned as is. `lstat`, as the copy reads them.
     *
     * @inner
     * @private
     * @param {string} source
     * @param {string} target
     * @returns {string} The path the copy would write
     */
    var intoExistingFolder = function(source, target) {
        try {
            if ( !fs.lstatSync(source).isDirectory() && fs.lstatSync(target).isDirectory() ) {
                return Path.join(target, Path.basename(source))
            }
        } catch (e) {}
        return target
    }

    /**
     * Whether two stats name one file, compared as node's own `fs.cp()` does: from
     * `bigint` stats, because an inode past 2^53 rounds alike as a Number, and never on
     * an inode or device of 0, which a filesystem with no stable inode reports for
     * every file.
     *
     * @inner
     * @private
     * @param {fs.BigIntStats} a
     * @param {fs.BigIntStats} b
     * @returns {boolean}
     */
    var isSameInode = function(a, b) {
        return !!a.ino && !!a.dev && a.ino === b.ino && a.dev === b.dev
    }

    /**
     * Whether two paths name one file: same resolved path, or the same inode (a
     * case-insensitive filesystem, a symlinked parent, a hard link). `lstat`, so a
     * symlink is not its target. A path that does not exist names nothing.
     *
     * @inner
     * @private
     * @param {string} a
     * @param {string} b
     * @returns {boolean}
     */
    var isSamePath = function(a, b) {
        try {
            if ( Path.resolve(a) === Path.resolve(b) ) {
                return true
            }
            return isSameInode( fs.lstatSync(a, { bigint: true }), fs.lstatSync(b, { bigint: true }) )
        } catch (e) {
            return false
        }
    }

    /**
     * Whether folder `outer` holds `inner`, at any depth. Compared by inode up from the
     * real path of `inner`'s parent, so another spelling, another case or a symlinked
     * parent counts. `inner` may not exist yet: the walk starts at its nearest existing
     * parent. Neither end counts as a folder when it is a symlink: the copy clears the
     * link and writes a real folder in its place.
     *
     * @inner
     * @private
     * @param {string} inner
     * @param {string} outer
     * @returns {boolean}
     */
    var isInsideFolder = function(inner, outer) {
        try {
            if ( fs.lstatSync(outer).isSymbolicLink() ) {
                return false
            }
            var folder = fs.statSync(outer, { bigint: true }), p = Path.dirname(Path.resolve(inner)), up;
            while ( !fs.existsSync(p) && p !== Path.dirname(p) ) {
                p = Path.dirname(p)
            }
            p = fs.realpathSync(p);
            do {
                if ( isSameInode(fs.statSync(p, { bigint: true }), folder) ) {
                    return true
                }
                up = p;
                p = Path.dirname(p)
            } while ( p !== up );
            return false
        } catch (e) {
            return false
        }
    }

    var mv = function(self, target) {
        // Per-call emitter — isolated to this move operation to prevent cross-call interference.
        var e = new Events.EventEmitter();
        if ( typeof(console.debug) != 'undefined' ) {
            console.debug("starting mv/copy from ", self.value, " to ", target);
        }
        cp(self.value, target)
            .onComplete(function onCpMv(err) {
                if ( typeof(console.debug) != 'undefined' ) {
                    console.debug("cp done... now unlinking source ", self.value);
                }
                if (err) {
                    e.emit('mv#complete', err);
                    return;
                }


                rm(self.value).onComplete( function(err, path){
                    if ( typeof(console.debug) != 'undefined' ) {
                        console.debug('rm() complete');
                    }
                    e.emit('mv#complete', err, path)
                })
            })

        return {
            /**
             * Complete event
             * @event mv#onComplete
             * */
            onComplete : function(callback) {
                //We want it once for the object path.
                e.once('mv#complete', function(err, path) {
                    if (err) {
                        console.error(err.stack)
                    }
                    callback(err, path)
                })
            }
        }
    }

    /**
     * _.rmSync() Delete a folder recursively
     *      if doesn't exists,
     *
     *      return
     *          err string if failed
     *          else return instance
     *
     * */
    _.prototype.rmSync = function() {

        if ( !existsSync(this.value) ) {
            return this // always return the instance for sync
        }
        cleanSlashes(this);

        try {
            // console.debug('rmSync() of ['+ this.value +'] : symlink ? '+ fs.lstatSync(this.value).isSymbolicLink());
            if ( fs.lstatSync(this.value).isSymbolicLink() ) {
                fs.unlinkSync(this.value);
                return this;
            }
            browseRemoveSync(this.value);
            return this // always return the instance for sync
        } catch (err) {
            return err // it has to be thrown clean to be "instanceof Error"
        }
    }

    var removeFoldersSync = function(list, l, i) {
        i = i || 0;
        if ( typeof(list[l]) == "undefined") {
            return list[l-1][list[l-1].length -1]
        } else {
            if (i === list[l].length-1 ) {
                i = 0;
                try {
                    fs.rmdirSync(list[l][i]);
                    ++l;
                    removeFoldersSync(list, l, i)
                } catch(err) {
                    if ( typeof(console.debug) != 'undefined' ) {
                        console.debug(err.stack); // always keep trace of the original stack
                    }
                    throw new Error(err.message)
                }
            } else {
                ++i;
                try {
                    fs.rmdirSync(list[l][i]);
                    removeFoldersSync(list, l, i)
                } catch(err) {
                    if ( typeof(console.debug) != 'undefined' ) {
                        console.debug(err.stack); // always keep trace of the original stack
                    }
                    throw new Error(err.message)
                }
            }
        }
    }

    var removeFileSync = function(filename) {
        try {
            fs.unlinkSync(filename)
        } catch (err) {
            if ( typeof(console.debug) != 'undefined' ) {
                console.debug(err.stack); // always keep trace of the original stack
            }
            throw new Error(err.message)
        }
    }

    var browseRemoveSync = function(source, list, folders, i) {
        list = ( typeof(list) != 'undefined' ) ? list : [];
        folders = ( typeof(folders) != 'undefined' ) ? folders : [];
        i = ( typeof(i) != 'undefined' ) ? i : 0;
        var err = false;

        if (list.length === 0) {
            list.push(source)
        }

        if (source == undefined) {
            if (folders.length > 0) {
                removeFoldersSync(folders.reverse(), 0, 0)
            } else {
                return list[list.length -1]
            }
        } else {

            var stats = fs.lstatSync(source);

            if (stats instanceof Error)
                return stats;

            if ( stats.isSymbolicLink() ) {
                err = removeFileSync(source);
                if (err instanceof Error)
                    return err;

                ++i;
                browseRemoveSync(list[i], list, folders, i)
            } else if ( stats.isDirectory() ) {

                if (folders.length == 0) {
                    folders[0] = [];
                    folders[0].push(source)
                } else {
                    var l =  source.substring( (folders[0][0].length) ).match(/\//g);
                    if (l == null) {
                        l = 0
                    } else {
                        l = l.length
                    }
                    if ( typeof(folders[l]) == 'undefined') {
                        folders[l] = []
                    }
                    folders[l].push(source)
                }

                var files = fs.readdirSync(source);

                if ( files instanceof Error)
                    return files;

                if ( typeof(files) != 'undefined') {
                    for (var f=0; f<files.length; ++f) {
                        list.push( _(source +'/'+ files[f]) )
                    }
                }
                ++i;
                browseRemoveSync(list[i], list, folders, i)

            } else {
                err = removeFileSync(source);
                if (err instanceof Error)
                    return err;

                ++i;
                browseRemoveSync(list[i], list, folders, i)
            }
        }
    }

    /**
     * rm
     *
     * A path another remove takes meanwhile is not a failure. Any other failure reaches
     * the callback, once (#B1045): a failed lstat, readdir or unlink stops the walk, and
     * after a failed rmdir it still tries the other folders. Before, a denied unlink read
     * as a success, and a failed lstat or readdir never called back.
     *
     * @callback callback
     * @param {boolean|Error} errResponse - `false` on success, an `Error` on failure
     * @param {string} [pathResponse]
     * */
    _.prototype.rm = function(callback) {
        var self = this;
        //Enter dir & start rm.
        self = cleanSlashes(self);
        var p = self.value;
        exists(p, function(found) {
            //console.debug(" does it exists ? ", p, exists );
            if (!found) {
                //console.debug("done removing ", p);
                callback(new Error('`'+p+'` not found'), p)

            } else {
                rm(p).onComplete( function(err, path) {
                    //console.debug("done removing... ", err);
                    callback(err, path)
                })
            }
        })
    }

    var rm = function(source) {
        // Per-call emitter — isolated to this remove operation to prevent cross-call interference.
        var e = new Events.EventEmitter();

        browseRemove(source,  function(err, path) {
            //console.debug('rm done...', err, path, " VS ", source);
            e.emit('rm#complete', err, path)
        });

        return {
            /**
             * Complete event
             * @event rm#onComplete
             * */
            onComplete : function(callback) {
                e.once('rm#complete', function(err, path) {
                    if (err) {
                        console.error(err.stack)
                    }
                    //console.debug('calling back now...', err, path);
                    //This one is listened by several rm().
                    callback(err, path)
                })
            }
        }
    }

    /**
     * Remove file, symlinks or folders recursively
     *
     * @param {string} path - Path to delete
     *
     * @callback callback
     * @param {string} errResponse
     * @param {string} [pathResponse]
     *
     * @param {array} [list] - Paths list regardless of type
     * @param {number} [i] - Path iterator
     * @param {string} [root] - Path to delete last
     * @param {array} [rootList] - List of files & folder for the path to delete
     *
     * @fires rm#onComplete
     * @fires rm#onError
     * @fires rm#onSuccess
     *
     * @private
     * */

    var removeFolders = function(list, l, i, callback) {
        i = i || 0
        if ( typeof(list[l]) == "undefined") {
            callback(false, list[l-1][list[l-1].length -1])
        } else {
            if (i === list[l].length-1 ) {
                i = 0;
                fs.rmdir(list[l][i], function(err) {
                    // #B1045 — ENOENT: another remove got there first, the folder is gone
                    if ( err && err.code != 'ENOENT' ) callback(err);

                    ++l;
                    removeFolders(list, l, i, callback)
                })

            } else {
                ++i;
                fs.rmdir(list[l][i], function(err) {
                    // #B1045 — ENOENT: another remove got there first, the folder is gone
                    if ( err && err.code != 'ENOENT' ) callback(err);

                    removeFolders(list, l, i, callback)
                })
            }
        }
    }


    /**
     * List a folder's entries into the remove walk's list. A folder that is already
     * gone has nothing to list (#B1045).
     *
     * @inner
     * @private
     * @param {string} source - Folder to read
     * @param {array} list - The walk's list, extended in place
     * @param {function} cb - Called with `(list)`, or `(list, err)` when the read failed
     * @returns {void}
     */
    var readContentToRemove = function(source, list, cb) {
        fs.readdir(source, function(err, files) {
            if (!err) {
                if ( typeof(files) != 'undefined') {
                    for (var f=0; f<files.length; ++f) {
                        list.push( _(source +'/'+ files[f]) )
                    }
                }
                cb(list)
            } else if ( err.code == 'ENOENT' ) {
                // #B1045 — another remove got there first: nothing left to list
                cb(list)
            } else {
                // #B1045 — was logged only, so the remove never completed
                console.error(err);
                cb(list, err)
            }
        })
    }

    var browseRemove = function(source, callback, list, folders, i) {
        list = ( typeof(list) != 'undefined' ) ? list : [];
        folders = ( typeof(folders) != 'undefined' ) ? folders : [];
        i = ( typeof(i) != 'undefined' ) ? i : 0;

        if (list.length === 0) {
            list.push(source)
        }

        if (source == undefined) {
            if (folders.length > 0) {
                removeFolders(folders.reverse(), 0, 0, callback)
            } else {
                callback(false, list[list.length -1])
            }
        } else {

            fs.lstat(source, function(err, stats) {
                if (!err) {
                    if ( stats.isDirectory() ) {

                        if (folders.length == 0) {
                            folders[0] = [];
                            folders[0].push(source)
                        } else {
                            //console.debug("want it !! ", source, " VS ", folders[0][0], folders[0][0].length );
                            var l =  source.substring( (folders[0][0].length) ).match(/\//g);
                            if (l == null) {
                                l = 0
                            } else {
                                l = l.length
                            }
                            if ( typeof(folders[l]) == 'undefined') {
                                folders[l] = []
                            }
                            folders[l].push(source)
                        }

                        readContentToRemove(source, list, function(_list, readErr){
                            if (readErr) {
                                return callback(readErr)
                            }
                            ++i;
                            browseRemove(_list[i], callback, _list, folders, i)
                        })

                    } else {
                        removeFile(source, function(err) {
                            // #B1045 — the error was dropped: a denied unlink reported a
                            // success with the file still there. ENOENT: another remove got
                            // there first.
                            if ( err && err.code != 'ENOENT' ) {
                                return callback(err)
                            }
                            ++i;
                            browseRemove(list[i], callback, list, folders, i)
                        })
                    }
                } else if ( err.code == 'ENOENT' ) {
                    // #B1045 — another remove got there first. This was logged and never
                    // called back, so a move or a remove of this path never completed.
                    ++i;
                    browseRemove(list[i], callback, list, folders, i)
                } else {
                    console.error(err);
                    callback(err)
                }

            })
        }
    }

    /**
     * Remove file
     *
     * @param {string} filename
     *
     * @callback callback
     * @param {string|boolean} error
     * @param {string} filename
     *
     *
     *
     * @private
     * */

    var removeFile = function(filename, callback) {
        fs.unlink(filename, function(err){
            if (err) {
                // #B1045 — ENOENT: another remove got there first, the caller carries on
                if ( err.code != 'ENOENT' ) {
                    console.error(err.stack);
                }
                callback(err)
            } else {
                callback(false)
            }
        })
    }

    /**
     * Returns a PathObject's value in unix style.
     *
     * The constructor stores the value with forward slashes, so it is returned as
     * is. A value holding back-slashes (only `cleanSlashes()` on win32, which joins
     * with `Path.sep`, or code writing `.value` directly) is returned untouched, as
     * before: on unix the retired path registry (#B703) never held a back-slash, so
     * it never converted one.
     *
     * @inner
     * @private
     * @param {object} self - The PathObject
     * @returns {string} `self.value`
     */
    var toUnixStyle = function(self) {
        return self.value;
    }
    /**
     * Returns the path in unix style (forward slashes).
     *
     * @returns {string} The path
     *
     * @example
     * new _('C:\\data\\folder\\file').toUnixStyle(); // 'C:/data/folder/file'
     */
    _.prototype.toUnixStyle = function() {
        return toUnixStyle(this)
    }

    /**
     * Returns a PathObject's value in win32 style: every forward slash becomes a
     * back-slash, on every call. The retired path registry (#B703) converted only a
     * value it had recorded — every value as constructed — and returned one it had
     * not recorded unconverted: a value `cleanSlashes()` had rewritten (a trailing
     * separator stripped) came back with forward slashes.
     *
     * @inner
     * @private
     * @param {object} self - The PathObject
     * @returns {string|*} The value with `/` replaced by `\`; a non-string value is
     *                     returned as is
     */
    var toWin32Style = function(self) {
        return ( typeof(self.value) == 'string' ) ? self.value.replace(/\//g, "\\") : self.value;
    }
    /**
     * Returns the path in win32 style (back-slashes).
     *
     * @returns {string} The path
     *
     * @example
     * new _('/srv/app/public').toWin32Style(); // '\\srv\\app\\public'
     */
    _.prototype.toWin32Style = function() {
        return toWin32Style(this)
    }

    /**
     * Check if a given path is valid
     *
     * Will pass as valid:
     * -------------------
     * C:\data\folder\file (  "C:\\data\\folder\\file" )
     * C:\data\folder\other file (  "C:\\data\\folder\\other\ file" )
     * /data/folder/file
     * /data/folder/other file ( "/data/folder/other\ file" )
     * \\192.168.0.1\folder\file ( "\\\\192.168.0.1\\folder\\file" )
     *
     * @returns {boolean} isReal
     *
     * @callback [ cb ]
     * @param {boolean} isReal
     * */
    _.prototype.isValidPath = function(cb) {
        // compatible nix & win32 - (sensitive) case handled for posix
        var re = /(^(?!:[\w]\:|\\)(\/[a-zA-Z_\-\s0-9\.]+)+|^(?:[\w]\:|\\)(\\[a-z_\-\s0-9\.]+)+)/;

        cleanSlashes(this); // ??
        if ( typeof(cb) != 'undefined' && typeof(cb) == 'function') {
            cb( re.test(this.value) )
        } else {
            return re.test(this.value)
        }
    }



    var parseCtxObject = function (o, obj) {

        for (let i in o) {
            if (o[i] !== null && typeof(o[i]) == 'object') {
                parseCtxObject(o[i], obj);
            } else if (o[i] == '_content_'){
                o[i] = obj
            }
        }

        return o
    }

    /**
     * setPath
     * Set path by name
     *
     * @param {String} name - Path name
     * @returns {String} path
     * */
    setPath = function(name, path) {

        if ( !path || typeof(path) == 'undefined' || path == '' ) {
            throw new Error('setPath("'+ name +'", path): path cannot be empty or undefined')
        }
        // check if symlink to get realpath
        // var stats = fs.lstatSync(path);
        // if (stats instanceof Error) {
        //     throw new stats
        // }
        // if ( stats.isSymbolicLink() ) {
        //     path = fs.realpathSync(path)
        // }
        var paths = null;
        if ( typeof(name) == 'string' && /\./.test(name) ) {
            var keys        = name.split(/\./g)
                , newObj    = {}
                , str       = '{'
                , _count    = 0;

            for (let k = 0, len = keys.length; k<len; ++k) {
                str +=  "\""+ keys.splice(0,1)[0] + "\":{";

                ++_count;
                if (k == len-1) {
                    str = str.substring(0, str.length-1);
                    str += "\"_content_\"";
                    for (let c = 0; c<_count; ++c) {
                        str += "}"
                    }
                }
            }

            newObj = parseCtxObject(JSON.parse(str), path);

            paths = getContext('paths');
            paths = merge(paths, newObj);
            setContext("paths", paths)

        } else {
            // normal case
            paths = getContext('paths');

            var userPaths = {};
            if ( typeof(name) == 'object') {
                for (let n in name) {
                    if ( typeof(name) == 'string' && /\./.test(name) ) {
                        setPath(n, name[n])
                    } else {
                        userPaths[n] = _(name[n]);
                        merge(paths, userPaths, true)
                    }
                }
                setContext('paths', paths)

            } else {
                paths[name] = path;
                setContext('paths', paths)
            }
        }
    }



    /**
     * Get path by name
     * @param {String} name Path name
     * @returns {String} path
     * */
    getPath = function(name) {
        var paths = getContext('paths');
        if ( typeof(paths[name]) != "undefined" ) {
            return paths[name]
        } else {
            throw new Error('Path `'+ name+'` not found. Check the spelling or add a new one using setPath("'+name+'", "\/your\/new\/pathname")')
        }
    }

    setPaths = function(paths) {
        setContext('paths', paths)
    }

    getPaths = function() {
        return getContext("paths")
    }

    /**
     * Wraps an EventEmitter that exposes `.onComplete(cb)` into a native Promise.
     *
     * Use this in `async` controller actions to `await` PathObject file operations
     * (`mkdir`, `cp`, `mv`, `rm`) and `Shell` commands — both of which fire
     * `.onComplete(err, result)` rather than returning a Promise.
     *
     * Implementation lives in `lib/async/src/main.js` (#M4). This global injection
     * delegates to the lib module for backward compatibility — existing call sites
     * use the global directly; new code can also `require` it via `lib.async`.
     *
     * @global
     * @function onCompleteCall
     * @see module:lib/async
     *
     * @param {EventEmitter} emitter - Object with an `.onComplete(cb)` method
     * @returns {Promise<*>} Resolves with the operation result, rejects on error
     *
     * @example
     * // In an async controller action. PathObject ops are callback-style and
     * // return `undefined`, so they are promisified rather than passed to
     * // onCompleteCall, which needs an object exposing `.onComplete(cb)`:
     * Controller.prototype.upload = async function(req, res, next) {
     *     var self = this;
     *     await new Promise(function(resolve, reject) {
     *         new _(self.uploadDir).mkdir(function(err) {
     *             if (err) return reject(err);
     *             resolve();
     *         });
     *     });
     *     self.renderJSON({ ok: true });
     * };
     */
    onCompleteCall = require('./../lib/async/src/main')

}//EO PathHelper.

module.exports = PathHelper