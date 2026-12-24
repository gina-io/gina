var os        = require('os');
var spawn     = require('child_process').spawn;

var CmdHelper = require('./../helper');
var hostUtil  = require('./../image/_host');
var console   = lib.logger;

/**
 * @module gina/lib/cmd/container/logs
 */
/**
 * Prints the log of ONE container on the container host that `image:build`
 * targets — `podman logs`. It works on a container that has ended, which is when
 * it matters most: a container that fails at boot leaves nothing but an exit
 * code in `container:ps --all`.
 *
 * Text mode hands gina's own stdout and stderr to podman, so what the container
 * wrote on stdout is on stdout, what it wrote on stderr is on stderr, byte for
 * byte, whatever the size. `--stream` is the machine-readable form, and the only
 * one: the frames of `image:run --stream`, so one reader serves both commands.
 *
 * Reading the log of a crashed container is a success. The container's own exit
 * code is reported in the `done` frame and never becomes this command's.
 *
 * `--follow` keeps printing until the container ends. It leaves nothing behind
 * on the host when it is interrupted — see
 * `lib/image-build.containerHostFollowSpawn`.
 *
 * "podman is not on this host" is decided on the inspect that comes first, never
 * on the log: a log may well contain « not found ».
 *
 * Container-host resolution is IDENTICAL to `image:build` / `image:run`: the
 * `GINA_CONTAINER_HOST` env override wins, then a Linux host with buildah on
 * PATH (native), then `container.host` in
 * `~/.gina/<shortVersion>/settings.json`, otherwise an actionable error
 * (exit 1).
 *
 * Usage:
 *  gina container:logs demo                 # the whole log
 *  gina container:logs demo --tail=50       # its last 50 lines, both streams together
 *  gina container:logs demo --follow        # until the container ends, or Ctrl-C
 *  gina container:logs demo --stream        # NDJSON frames
 *
 * Output contract:
 *  - text (default): the container's own output and nothing else, exit 0.
 *  - `--stream`: NDJSON frames, one per line — `start` (`host`, `id`, `name`,
 *    `state`) → `log`* (`stream: "stdout"|"stderr"`, `line`) → `done` (`state`,
 *    `exitCode`) | `error`. `exitCode` is null while the container has not
 *    ended; with `--follow`, `done` is read again once the log has ended, and
 *    both are null if the container was removed meanwhile.
 *  - failures (usage, invalid target, unresolvable host, run-incapable host, no
 *    such container, a container that keeps no log, podman error): the reason
 *    on stdout, exit 1 (an `error` frame in stream mode). In text mode a
 *    signal that ends the process carrying the log gives 128 + its number.
 *
 * @class Logs
 * @constructor
 * @param {object} opt - Parsed command-line options
 * @param {object} opt.client - Socket client for terminal output
 * @param {string[]} opt.argv - Full argv array
 * @param {number} [opt.debugPort] - Node.js inspector port
 * @param {boolean} [opt.debugBrkEnabled] - True when --inspect-brk is active
 * @param {object} cmd - The cmd dispatcher object (lib/cmd/index.js)
 *
 * @example
 * // Why did it exit?
 * //   $ gina container:logs demo --tail=50
 *
 * @example
 * // The error output alone, from the frames.
 * //   $ gina container:logs demo --stream | jq -r 'select(.stream == "stderr") | .line'
 */
function Logs(opt, cmd) {

    var self = { format: 'text', stream: false, follow: false };

    /**
     * Pure OCI packaging primitives — spawn-arg assembly and the container-token
     * gate. See `lib/image-build`.
     *
     * @inner
     * @constant
     */
    var imageBuild = lib.imageBuild;

    /**
     * True once a terminal line has been written: a child can report both an
     * `error` and a `close`.
     *
     * @inner
     * @type {boolean}
     */
    var ended = false;

    /**
     * Writes one NDJSON frame. Through `process.stdout`, not `fs.writeSync`: a
     * log can be far larger than a pipe holds, and a synchronous write to a full
     * pipe throws EAGAIN once the pipe is non-blocking.
     *
     * @inner
     * @private
     * @param {object}   frame   - The frame (`type` plus payload fields)
     * @param {function} [onOut] - Called once the frame has been handed to the OS
     * @returns {boolean} False when the reader is behind (wait for `drain`)
     */
    var emitFrame = function (frame, onOut) {
        return process.stdout.write(JSON.stringify(frame) + '\n', onOut);
    };

    /**
     * Terminal failure: the reason to stdout (an `error` frame in stream mode,
     * plain text otherwise — the family convention consumers already
     * ANSI-strip), then exit 1.
     *
     * @inner
     * @private
     * @param {string} reason - User-facing failure reason
     * @returns {void}
     */
    var fail = function (reason) {
        if (ended) return;
        ended = true;
        if (self.stream) {
            emitFrame({ type: 'error', error: { message: reason } }, function () { process.exit(1); });
            return;
        }
        console.error(reason);
        process.exit(1);
    };

    /**
     * Parse the target + flags, validate, resolve the host, read the container,
     * then its log.
     *
     * @inner
     * @private
     */
    var init = function () {

        new CmdHelper(self, opt.client, { port: opt.debugPort, brkEnabled: opt.debugBrkEnabled });
        if ( !isCmdConfigured() ) return false;

        var p = self.params || {};
        self.stream = !!p['stream'];
        self.follow = !!p['follow'];

        var targets = [];
        var tail    = null;
        for (var i = 3, len = process.argv.length; i < len; i++) {
            var arg = process.argv[i];
            if (/^\-\-format=/.test(arg)) self.format = arg.substring(arg.indexOf('=') + 1) || 'text';
            // `--tail 50` leaves a bare `--tail`: refused below, never read as « no limit »
            if (/^\-\-tail(=|$)/.test(arg)) tail = arg.substring('--tail='.length);
            if (!/^\-/.test(arg)) targets.push(arg);
        }

        if (self.format !== 'text') {
            return fail('`container:logs` has no --format=' + self.format + ' — use --stream for machine-readable output');
        }

        // ---- gates: every user-controlled token, BEFORE any assembly --------
        if (tail !== null && !/^\d{1,9}$/.test(tail)) {
            return fail('invalid --tail `' + tail + '` — expected a whole number of lines, e.g. --tail=50');
        }
        if (!targets.length) {
            return fail('`container:logs` requires a container name or id. Usage: gina container:logs <name|id> [--tail=<n>] [--follow] [--stream] (see `gina container:ps --all`)');
        }
        if (targets.length > 1) {
            return fail('`container:logs` reads one container at a time — got `' + targets.join('`, `') + '`');
        }
        var target = targets[0];
        if (!imageBuild.isValidContainerToken(target)) {
            return fail('invalid container `' + target + '` — expected a letter or digit followed by letters, digits, `_`, `.` or `-`');
        }

        var host = hostUtil.resolveHost();
        if (host.mode === 'error') {
            return fail(host.reason);
        }
        var hostLabel = (host.mode === 'native') ? 'native' : host.descriptor;

        var found = hostUtil.inspectContainer(host, hostLabel, target, 'container:logs');
        if (found.reason) {
            return fail(found.reason);
        }
        if (found.container.logDriver === 'none') {
            return fail('`' + target + '` keeps no log on ' + hostLabel + ' — it was started with the `none` log driver');
        }

        return readLog(host, hostLabel, found.container, tail);
    };

    /**
     * Starts `podman logs` and hands its output over: directly in text mode, as
     * `log` frames in stream mode.
     *
     * @inner
     * @private
     * @param {object}      host      - The resolved host descriptor
     * @param {string}      hostLabel - 'native' or the ssh descriptor
     * @param {object}      container - The container that was read (`parseContainerState`)
     * @param {string|null} tail      - The gated `--tail` value, or null for the whole log
     * @returns {void}
     */
    var readLog = function (host, hostLabel, container, tail) {

        var logArgs = ['logs'];
        if (tail !== null) logArgs.push('--tail', tail);
        if (self.follow)   logArgs.push('--follow');
        logArgs.push(container.id);

        var spawnCmd = self.follow
            ? imageBuild.containerHostFollowSpawn(host, logArgs)
            : imageBuild.containerHostSpawn(host, logArgs, 'podman');

        if (self.stream) {
            // The reader went away: nothing more can be said to it.
            process.stdout.on('error', function () { process.exit(1); });
            emitFrame({
                type  : 'start',
                host  : hostLabel,
                id    : container.id,
                name  : container.name,
                state : container.state
            });
        }

        var out   = self.stream ? 'pipe' : null;
        var child = spawn(spawnCmd.command, spawnCmd.args, {
            // --follow: this pipe stays open for as long as gina lives; its end is
            // what ends the podman on the host (containerHostFollowSpawn).
            stdio: [self.follow ? 'pipe' : 'ignore', out || 1, out || 2]
        });
        if (child.stdin) {
            child.stdin.on('error', function () { /* the host closed first — the exit code says why */ });
        }

        var lastErr = '';
        if (self.stream) {
            ['stdout', 'stderr'].forEach(function (which) {
                var pending = '';
                var onLine  = function (line) {
                    if (which === 'stderr') lastErr = line;
                    if (emitFrame({ type: 'log', stream: which, line: line })) return;
                    // The reader is behind: stop reading the host until it catches up.
                    child.stdout.pause();
                    child.stderr.pause();
                };
                child[which].setEncoding('utf8');
                child[which].on('data', function (chunk) {
                    var lines = (pending + chunk).split('\n');
                    pending = lines.pop();
                    lines.forEach(onLine);
                });
                child[which].on('end', function () {
                    if (pending) onLine(pending); // an unterminated last line
                });
            });
            process.stdout.on('drain', function () {
                child.stdout.resume();
                child.stderr.resume();
            });
        }

        child.on('error', function (err) {
            fail('could not read the log of `' + (container.name || container.id) + '` on ' + hostLabel + ' — ' + (err.message || err));
        });

        child.on('close', function (code, signal) {
            // Text mode: the child writes to gina's own stdout, so a signal may be the
            // SIGPIPE of a reader that left. Stream mode owes a terminal frame (below).
            if (signal && !self.stream) {
                return process.exit(128 + (os.constants.signals[signal] || 0));
            }
            if (signal || code !== 0) {
                // In text mode podman's own message is already on stderr.
                return fail('reading the log of `' + (container.name || container.id) + '` ' +
                    (signal ? 'was ended by ' + signal : 'failed (exit ' + code + ')') + ' on ' + hostLabel +
                    (lastErr ? ' — ' + lastErr : ''));
            }
            if (!self.stream) {
                return process.exit(0);
            }

            var last = container;
            if (self.follow) {
                // The log ended because the container did: read how.
                last = hostUtil.inspectContainer(host, hostLabel, container.id, 'container:logs').container
                    || { state: null, exitCode: null };
            }
            ended = true;
            emitFrame({ type: 'done', state: last.state, exitCode: last.exitCode }, function () { process.exit(0); });
        });
    };

    init();
}

module.exports = Logs;
