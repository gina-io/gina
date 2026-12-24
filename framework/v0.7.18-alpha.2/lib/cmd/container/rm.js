var fs        = require('fs');
var spawnSync = require('child_process').spawnSync;

var CmdHelper = require('./../helper');
var hostUtil  = require('./../image/_host');
var console   = lib.logger;

/**
 * @module gina/lib/cmd/container/rm
 */
/**
 * Removes ONE container from the container host that `image:build` targets —
 * `podman rm`.
 *
 * A container that has ended, or never started, is removed. A running one is
 * refused unless `--force` is given: podman then stops it first (SIGTERM, and
 * SIGKILL after its 10 s grace period).
 *
 * The container is read before it is removed, for two reasons: a removed
 * container can no longer say who it was or how it ended, and `podman rm --force`
 * answers success, silently, for a name that does not exist (measured, podman
 * 5.8.11) — here a missing container is always an error. The removal then names
 * the id that was read, so it cannot hit another container that took the name
 * in between.
 *
 * Anonymous volumes are left in place, as `podman rm` leaves them. There is no
 * bulk form.
 *
 * Container-host resolution is IDENTICAL to `image:build` / `image:run`: the
 * `GINA_CONTAINER_HOST` env override wins, then a Linux host with buildah on
 * PATH (native), then `container.host` in
 * `~/.gina/<shortVersion>/settings.json`, otherwise an actionable error
 * (exit 1).
 *
 * Usage:
 *  gina container:rm demo                  # a container that is not running
 *  gina container:rm demo --force          # stop it first if it runs
 *  gina container:rm demo --format=json    # { host, id, name, result, exitCode }
 *
 * Output contract:
 *  - text (default): e.g. `[container:rm] demo removed (exit 1) on <host>`.
 *  - `--format=json`: `{ host, id, name, result, exitCode }` on stdout
 *    (synchronous `fs.writeSync` so `process.exit()` cannot truncate it on a
 *    pipe), exit 0 — the keys of `container:stop`. `result` is `removed` (it was
 *    not running) or `forced` (it was, and `--force` stopped it). `exitCode` is
 *    the code it had ended with, null when it was running or never started.
 *  - failures (usage, invalid target, unresolvable host, run-incapable host, no
 *    such container, still running): the reason on stdout, exit 1.
 *
 * @class Rm
 * @constructor
 * @param {object} opt - Parsed command-line options
 * @param {object} opt.client - Socket client for terminal output
 * @param {string[]} opt.argv - Full argv array
 * @param {number} [opt.debugPort] - Node.js inspector port
 * @param {boolean} [opt.debugBrkEnabled] - True when --inspect-brk is active
 * @param {object} cmd - The cmd dispatcher object (lib/cmd/index.js)
 *
 * @example
 * // Remove a container that failed at boot, once its log has been read.
 * //   $ gina container:logs demo
 * //   $ gina container:rm demo
 *
 * @example
 * // Every container that has ended.
 * //   $ gina container:ps --all --format=json \
 * //       | jq -r '.containers[] | select(.state == "exited") | .name' \
 * //       | xargs -r -n 1 gina container:rm
 */
function Rm(opt, cmd) {

    var self = { format: 'text' };

    /**
     * Pure OCI packaging primitives — spawn-arg assembly and the container-token
     * gate. See `lib/image-build`.
     *
     * @inner
     * @constant
     */
    var imageBuild = lib.imageBuild;

    /**
     * The states in which podman refuses a removal without `--force`.
     *
     * @inner
     * @constant {string[]}
     */
    var LIVE_STATES = ['running', 'paused', 'stopping'];

    /**
     * Terminal failure: the reason to stdout (plain text — the family
     * convention consumers already ANSI-strip), then exit 1.
     *
     * @inner
     * @private
     * @param {string} reason - User-facing failure reason
     * @returns {void}
     */
    var fail = function (reason) {
        console.error(reason);
        process.exit(1);
    };

    /**
     * Parse the target + flags, validate, resolve the host, read the container,
     * remove it, report.
     *
     * @inner
     * @private
     */
    var init = function () {

        new CmdHelper(self, opt.client, { port: opt.debugPort, brkEnabled: opt.debugBrkEnabled });
        if ( !isCmdConfigured() ) return false;

        var forced  = !!(self.params && self.params['force']);
        var targets = [];

        for (var i = 3, len = process.argv.length; i < len; i++) {
            var arg = process.argv[i];
            if (/^\-\-format=/.test(arg)) self.format = arg.substring(arg.indexOf('=') + 1) || 'text';
            if (!/^\-/.test(arg)) targets.push(arg);
        }

        if (['text', 'json'].indexOf(self.format) < 0) {
            return fail('unsupported --format `' + self.format + '` — use `text` or `json`');
        }

        // ---- gates: every user-controlled token, BEFORE any assembly --------
        if (!targets.length) {
            return fail('`container:rm` requires a container name or id. Usage: gina container:rm <name|id> [--force] [--format=json] (see `gina container:ps --all`)');
        }
        if (targets.length > 1) {
            return fail('`container:rm` removes one container at a time — got `' + targets.join('`, `') + '`');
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

        var found = hostUtil.inspectContainer(host, hostLabel, target, 'container:rm');
        if (found.reason) {
            return fail(found.reason);
        }
        var container = found.container;
        var name      = container.name || target;

        var rmArgs   = forced ? ['rm', '--force', container.id] : ['rm', container.id];
        var spawnCmd = imageBuild.containerHostSpawn(host, rmArgs, 'podman');
        var res = spawnSync(spawnCmd.command, spawnCmd.args, { encoding: 'utf8' });

        if (res.error) {
            return fail('could not remove `' + name + '` on ' + hostLabel + ' — ' + (res.error.message || res.error));
        }
        if (res.status !== 0) {
            var errTail = String(res.stderr || '').trim();
            var reason  = 'removing `' + name + '` failed (exit ' + res.status + ') on ' + hostLabel;
            if (/cannot be removed without force/i.test(errTail)) {
                reason = '`' + name + '` is ' + (container.state || 'running') + ' on ' + hostLabel +
                    ' — stop it first (`gina container:stop ' + name + '`), or pass --force';
            } else if (errTail) {
                reason += ' — ' + errTail.split('\n').slice(-3).join(' | ');
            }
            return fail(reason);
        }

        // Without --force podman removes only what is not running, whatever was read before.
        var result = (forced && LIVE_STATES.indexOf(container.state) > -1) ? 'forced' : 'removed';

        if (self.format === 'json') {
            fs.writeSync(1, JSON.stringify({
                host     : hostLabel,
                id       : container.id,
                name     : name,
                result   : result,
                exitCode : container.exitCode
            }) + '\n');
        } else {
            fs.writeSync(1, '[container:rm] ' + name + ' ' + (result === 'forced' ? 'stopped and removed' : 'removed') +
                (container.exitCode === null ? '' : ' (exit ' + container.exitCode + ')') +
                ' on ' + hostLabel + '\n');
        }
        process.exit(0);
    };

    init();
}

module.exports = Rm;
