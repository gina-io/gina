var fs           = require('fs');
var childProcess = require('child_process');
var console      = lib.logger;

var CmdHelper   = require('./../helper');
var auditReport = require('./inc/audit-report');

/**
 * @module gina/lib/cmd/connector/audit
 */
/**
 * Audits the npm drivers of a project's connectors for known vulnerabilities
 * (#CN14): runs `npm audit --json` in the project, keeps what reaches a driver that
 * `connectors.json` declares (its own advisories and those of its dependencies),
 * and exits 1 when one is at or above `--audit-level`, so it can gate a CI step.
 *
 * It fails closed: whenever the audit could not run (npm missing or timed out, no
 * lockfile, a registry that does not answer, output it cannot read, a driver that is
 * installed but absent from the lockfile) it exits 1 with the reason, and never
 * reports a clean project. Only npm's audit is read; a Bun, pnpm or Yarn project is
 * told which command to run instead.
 *
 * Usage:
 *   gina connector:audit @<project>                          # fails on high and critical
 *   gina connector:audit @<project> --audit-level=moderate   # info | low | moderate | high | critical
 *   gina connector:audit @<project> --format=json            # machine-readable report
 *   gina connector:audit                                     # from the folder of a registered project
 *
 * Exit codes: 0 when no driver has a vulnerability at or above the level; 1 when
 * one has, when the audit could not run, or on a usage error.
 *
 * @class Audit
 * @constructor
 * @param {object} opt - Parsed command-line options
 * @param {object} opt.client - Socket client for terminal output
 * @param {string[]} opt.argv - Full argv array
 * @param {number} [opt.debugPort] - Node.js inspector port
 * @param {boolean} [opt.debugBrkEnabled] - True when --inspect-brk is active
 * @param {object} cmd - The cmd dispatcher object (lib/cmd/index.js)
 *
 * @example
 * // Fail the pipeline when a connector driver has a high or critical advisory.
 * //   $ gina connector:audit @myproject
 */
function Audit(opt, cmd) {
    var self = {};

    /**
     * Connector driver registry: `connector` type → npm driver, AI `protocol`
     * scheme → npm driver. See `lib/connector-registry/src/main.js`.
     *
     * @inner
     * @constant
     */
    var registry = lib.connectorRegistry;

    /**
     * What `npm` is run with. The settings are given here because npm's own
     * configuration can empty the report while the command still exits 0: `offline`
     * skips the request, and `omit=dev` (also set by `NODE_ENV=production`) leaves
     * out a driver declared as a dev dependency.
     *
     * @inner
     * @constant
     * @type {string[]}
     */
    var NPM_ARGS = ['audit', '--json', '--offline=false', '--include=dev', '--include=optional', '--include=peer'];

    /**
     * Limit of the npm run, in milliseconds.
     *
     * @inner
     * @constant
     * @type {number}
     */
    var NPM_TIMEOUT = 120000;

    /**
     * Checks the options, gathers the drivers, runs the audit and prints the report.
     *
     * @inner
     * @private
     */
    var init = function() {

        new CmdHelper(self, opt.client, { port: opt.debugPort, brkEnabled: opt.debugBrkEnabled });
        if ( !isCmdConfigured() ) return false;

        var params = self.params || {};
        // An empty value (`--audit-level=$UNSET`) is refused below, not replaced by the default.
        var format = ( typeof(params.format) == 'undefined' ) ? 'text' : params.format;
        var level  = ( typeof(params['audit-level']) == 'undefined' ) ? 'high' : params['audit-level'];
        var extra  = process.argv.slice(3).filter(function(arg) { return !/^[-@]/.test(arg) });

        if ( format !== 'text' && format !== 'json' ) {
            return fail('--format must be `text` or `json` (got `' + format + '`)');
        }
        if ( auditReport.LEVELS.indexOf(level) < 0 ) {
            return fail('--audit-level must be one of: ' + auditReport.LEVELS.join(', ') + ' (got `' + level + '`)');
        }
        if ( extra.length > 0 ) {
            return fail('it audits every connector of a project and takes no connector or bundle name (got `' + extra.join(' ') + '`)');
        }

        // With no project registered at all, CmdHelper takes any `@<name>` for a project
        // in the current folder: read the registry itself, so that an unknown name cannot pass.
        if ( !requireJSON(self.projectConfigPath)[self.projectName] ) {
            return fail('@' + self.projectName + ' is not registered. Add it with `gina project:add @' + self.projectName + ' --path=<folder>`, or run `gina project:list`');
        }

        var projectPath = self.projects[self.projectName].path;
        var found       = gatherDrivers(projectPath);
        var names       = Object.keys(found.drivers);
        var report      = { fail: false, drivers: [] };
        var lockfile    = null;

        if ( names.length > 0 ) {
            lockfile = findLockfile(projectPath);
            report   = auditReport.buildReport(runNpmAudit(projectPath), names, readLockfile(projectPath, lockfile), level, names.filter(function(name) {
                return fs.existsSync(_(projectPath + '/node_modules/' + name + '/package.json', true));
            }));
        }

        report.drivers.forEach(function(driver) { driver.connectors = found.drivers[driver.name] });
        print({
            project        : self.projectName,
            packageManager : 'npm',
            lockfile       : lockfile,
            auditLevel     : level,
            fail           : report.fail,
            drivers        : report.drivers,
            skipped        : found.skipped
        }, format);
    };

    /**
     * Prints why the audit did not run and exits 1. Written synchronously: an exit
     * does not wait for a pipe.
     *
     * @inner
     * @private
     * @param {string} message
     */
    var fail = function(message) {
        fs.writeSync(2, '[connector:audit] ' + message + '\n');
        process.exit(1);
    };

    /**
     * The npm driver of a connector entry. The type is `entry.connector`, or the
     * entry's key when it has none, as `connector:list` reads it.
     *
     * @inner
     * @private
     * @param {object} entry
     * @param {string} key - Logical connector name
     * @returns {{type: string, npm: string|null, reason: string|null}} `reason` says why there is no package to audit
     */
    var resolveDriver = function(entry, key) {
        var type   = (entry && entry.connector) || key;
        var isAI   = ( type === 'ai' );
        var scheme = isAI ? String((entry && entry.protocol) || '').split(':')[0].toLowerCase() : null;
        var driver = isAI ? registry.getAIDriver(scheme) : registry.getDriver(type);
        if ( !driver ) {
            return { type: type, npm: null, reason: isAI ? 'unknown `ai` protocol, no driver known' : 'unknown connector type, no driver known' };
        }
        return { type: type, npm: driver.npm || null, reason: driver.builtin ? 'built-in driver, no package to audit' : null };
    };

    /**
     * Collects the npm drivers behind every connector of the project: the shared
     * entries, and each bundle's as the bundle sees them (merged over the shared entry
     * of the same name). A shared entry that a bundle overrides is kept, unlike in
     * `connector:list`: the other bundles still use it.
     * A file that exists but does not parse ends the command with exit code 1
     * (`requireJSON`).
     *
     * @inner
     * @private
     * @param {string} projectPath
     * @returns {{drivers: Object<string, string[]>, skipped: object[]}} The connectors (`shared/<name>`, `<bundle>/<name>`) by driver, and those without a package
     */
    var gatherDrivers = function(projectPath) {
        var out     = { drivers: {}, skipped: [] };
        var read    = function(file) {
            var filename = _(projectPath + '/' + file, true);
            return fs.existsSync(filename) ? (requireJSON(filename) || {}) : null;
        };
        var add     = function(entry, key, owner) {
            var driver = resolveDriver(entry, key), name = owner + '/' + key;
            if ( !driver.npm ) {
                out.skipped.push({ connector: name, type: driver.type, reason: driver.reason });
                return;
            }
            out.drivers[driver.npm] = (out.drivers[driver.npm] || []).concat(name);
        };
        var isEntry = function(key) { return key !== '$schema' };

        var manifest = read('manifest.json');
        if ( !manifest ) {
            fail('no manifest.json in ' + projectPath);
        }
        var shared   = read('shared/config/connectors.json') || {};
        Object.keys(manifest.bundles || {}).sort().forEach(function(bundle) {
            var src = manifest.bundles[bundle].src;
            var own = src ? (read(src + '/config/connectors.json') || {}) : {};
            Object.keys(own).filter(isEntry).forEach(function(key) {
                add(lib.connectorConfig.resolve(shared, own, key).entry, key, bundle);
            });
        });
        Object.keys(shared).filter(isEntry).forEach(function(key) {
            add(shared[key], key, 'shared');
        });
        return out;
    };

    /**
     * Names the lockfile npm reads, or exits 1: without one npm has nothing to
     * audit, and another package manager's project needs that manager's audit.
     *
     * @inner
     * @private
     * @param {string} projectPath
     * @returns {string} The lockfile's name
     */
    var findLockfile = function(projectPath) {
        var lock = auditReport.detectLockfile(fs.readdirSync(projectPath));
        if ( !lock ) {
            fail('no package-lock.json in ' + projectPath + ': create it with `npm install --package-lock-only`, then run this command again');
        }
        if ( lock.pm !== 'npm' ) {
            fail(lock.file + ' found: this command reads npm\'s audit only. Run instead: ' + lock.audit);
        }
        return lock.file;
    };

    /**
     * Reads the lockfile, or exits 1 when it does not parse.
     *
     * @inner
     * @private
     * @param {string} projectPath
     * @param {string} file
     * @returns {object}
     */
    var readLockfile = function(projectPath, file) {
        try {
            return JSON.parse(fs.readFileSync(_(projectPath + '/' + file, true), 'utf8'));
        } catch (err) {
            fail('could not read ' + file + ': ' + err.message);
        }
    };

    /**
     * Runs `npm audit --json` in the project, or exits 1 when it gave no report.
     * npm's own exit code is not read: it is 1 both for findings and for a failure.
     *
     * @inner
     * @private
     * @param {string} projectPath
     * @returns {object} The `vulnerabilities` block of npm's report
     */
    var runNpmAudit = function(projectPath) {
        var run = childProcess.spawnSync('npm', NPM_ARGS, {
            cwd       : projectPath,
            encoding  : 'utf8',
            timeout   : NPM_TIMEOUT,
            maxBuffer : 64 * 1024 * 1024
        });
        if ( run.error ) {
            fail( ( run.error.code === 'ENOENT' ) ? 'npm was not found on the PATH'
                : ( run.error.code === 'ETIMEDOUT' ) ? 'npm audit did not answer within ' + (NPM_TIMEOUT / 1000) + ' seconds'
                : 'npm audit could not run: ' + run.error.message );
        }
        var audit = auditReport.parseNpmAudit(run.stdout);
        if ( audit.error ) {
            fail('the audit could not run: ' + audit.error + ( run.stdout ? '' : '\n' + run.stderr.trim() ));
        }
        return audit.vulnerabilities;
    };

    /**
     * Prints the report, then exits with its verdict once stdout has been handed to
     * the OS (a pipe takes it asynchronously, #B653).
     *
     * @inner
     * @private
     * @param {object} report
     * @param {string} format - `text` or `json`
     */
    var print = function(report, format) {
        process.stdout.write( ( format === 'json' ) ? JSON.stringify(report) + '\n' : toText(report), function() {
            process.exit( report.fail ? 1 : 0 );
        });
    };

    /**
     * What npm offers as a fix.
     *
     * @inner
     * @private
     * @param {object|boolean|null} fix - npm's `fixAvailable`
     * @returns {string}
     */
    var describeFix = function(fix) {
        if ( fix && fix.name ) {
            return 'npm install ' + fix.name + '@' + fix.version + ( fix.isSemVerMajor ? ' (a major version change)' : '' );
        }
        return fix ? 'npm audit fix' : 'none available';
    };

    /**
     * Renders the report as text: one block per driver, then the verdict.
     *
     * @inner
     * @private
     * @param {object} report
     * @returns {string}
     */
    var toText = function(report) {
        var states = {
            clean    : 'clean',
            missing  : 'not installed, not audited',
            unlocked : 'NOT AUDITED: installed, but not in ' + report.lockfile
        };
        var lines  = ['@' + report.project + ':'];
        var counts = { clean: 0, vulnerable: 0, missing: 0, unlocked: 0 };

        report.drivers.forEach(function(driver) {
            counts[driver.status]++;
            lines.push('  ' + driver.name + ( driver.version ? '@' + driver.version : '' ) + ' (' + driver.connectors.join(', ') + '): '
                + ( states[driver.status] || driver.severity ));
            driver.advisories.forEach(function(advisory) {
                lines.push('      ' + advisory.severity + '  ' + advisory.title);
                lines.push('          ' + advisory.path.join(' > ') + '  ' + advisory.range + '  ' + advisory.url);
            });
            if ( driver.status === 'vulnerable' ) {
                lines.push('      fix: ' + describeFix(driver.fix));
            }
        });
        report.skipped.forEach(function(skipped) {
            lines.push('  ' + skipped.connector + ' (' + skipped.type + '): ' + skipped.reason);
        });

        lines.push('');
        lines.push( ( report.drivers.length === 0 ? 'No npm driver to audit. '
            : report.drivers.length + ' driver' + ( report.drivers.length === 1 ? '' : 's' ) + ': '
                + counts.vulnerable + ' vulnerable, ' + counts.clean + ' clean, ' + (counts.missing + counts.unlocked) + ' not audited. ' )
            + ( report.fail ? 'FAIL' : 'PASS' ) + ' (--audit-level=' + report.auditLevel + ')' );
        return lines.join('\n') + '\n';
    };

    init();
}

module.exports = Audit;
