/*
 * This file is part of the gina package.
 * Copyright (c) 2009-2026 Rhinostone <contact@gina.io>
 *
 * For the full copyright and license information, please view the LICENSE
 * file that was distributed with this source code.
 */

/**
 * @module gina/lib/cmd/connector/inc/audit-report
 *
 * The decisions of `connector:audit` (#CN14), apart from the command that runs
 * npm and prints: which package manager owns the project, what npm's audit says
 * about each connector driver, and whether the audit fails.
 *
 * It fails closed. Output this module cannot read (not JSON, npm's own `error`,
 * another report version, no `vulnerabilities`) is an error, never a clean
 * report, and a severity it does not know counts as the highest one.
 *
 * This module is pure: it requires nothing and reads no framework global, so it
 * is unit-testable by a direct `require`.
 */

/**
 * npm's severities, lowest first.
 *
 * @constant
 * @type {string[]}
 */
var LEVELS = ['info', 'low', 'moderate', 'high', 'critical'];

/**
 * Lockfiles in the order `connector:add --install` probes them, plus Bun's text
 * lockfile and npm's shrinkwrap, which npm reads before `package-lock.json`. Only
 * npm's audit names the dependency path from a driver to a vulnerable package, so
 * the others carry the command to run instead.
 *
 * @constant
 * @type {Array<{file: string, pm: string, audit: string}>}
 */
var LOCKFILES = [
    { file: 'bun.lockb',           pm: 'bun',  audit: 'bun audit' },
    { file: 'bun.lock',            pm: 'bun',  audit: 'bun audit' },
    { file: 'pnpm-lock.yaml',      pm: 'pnpm', audit: 'pnpm audit' },
    { file: 'yarn.lock',           pm: 'yarn', audit: 'yarn npm audit (yarn audit on Yarn 1)' },
    { file: 'npm-shrinkwrap.json', pm: 'npm',  audit: 'npm audit' },
    { file: 'package-lock.json',   pm: 'npm',  audit: 'npm audit' }
];

/**
 * @inner
 * @private
 * @param {object} obj
 * @param {string} key
 * @returns {boolean} True for an own property (a package may be named `constructor`)
 */
var has = function(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
};

/**
 * @inner
 * @private
 * @param {string} severity
 * @returns {number} Rank in LEVELS; an unknown severity ranks as the highest
 */
var rank = function(severity) {
    var i = LEVELS.indexOf(severity);
    return ( i < 0 ) ? LEVELS.length - 1 : i;
};

/**
 * Tells which package manager owns a project from the names in its root.
 *
 * @memberof module:gina/lib/cmd/connector/inc/audit-report
 * @param   {string[]} names - File names in the project root
 * @returns {{file: string, pm: string, audit: string}|null} null without a lockfile
 *
 * @example
 * detectLockfile(['package.json', 'package-lock.json']).pm; // 'npm'
 */
var detectLockfile = function(names) {
    for (var i = 0, len = LOCKFILES.length; i < len; i++) {
        if ( names.indexOf(LOCKFILES[i].file) > -1 ) {
            return LOCKFILES[i];
        }
    }
    return null;
};

/**
 * Reads the output of `npm audit --json`. npm exits 1 both when it finds
 * something and when it could not audit, so only the output tells them apart.
 *
 * @memberof module:gina/lib/cmd/connector/inc/audit-report
 * @param   {string} stdout
 * @returns {{error: string|null, vulnerabilities: object|null}}
 *
 * @example
 * parseNpmAudit('{"error":{"code":"ENOLOCK","summary":"This command requires an existing lockfile."}}').error;
 * // 'ENOLOCK: This command requires an existing lockfile.'
 */
var parseNpmAudit = function(stdout) {
    var fail = function(message) {
        return { error: message, vulnerabilities: null };
    };
    var data = null;
    try {
        data = JSON.parse(stdout);
    } catch (e) {
        return fail('npm audit did not print JSON');
    }
    if ( !data || typeof(data) != 'object' ) {
        return fail('npm audit did not print a report');
    }
    if ( data.error ) {
        // a registry that does not answer leaves `error` empty and fills `message`
        return fail( [data.error.code, data.error.summary].filter(Boolean).join(': ') || data.message || 'npm audit reported an error' );
    }
    if ( data.auditReportVersion !== 2 ) {
        return fail('unsupported npm audit report version: ' + data.auditReportVersion + ' (npm 7 or later is required)');
    }
    if ( !data.vulnerabilities || typeof(data.vulnerabilities) != 'object' ) {
        return fail('npm audit printed no vulnerabilities block');
    }
    return { error: null, vulnerabilities: data.vulnerabilities };
};

/**
 * Collects the advisories that reach a package: its own, then those of the
 * dependencies npm names in `via`, each with the path that leads to it.
 *
 * @inner
 * @private
 * @param {object} vulnerabilities - From parseNpmAudit()
 * @param {string} name
 * @param {string[]} trail - Packages from the driver down to `name`
 * @param {object} seen - Packages already walked (npm's graph can hold cycles)
 * @param {object[]} out
 * @returns {object[]} out
 */
var collect = function(vulnerabilities, name, trail, seen, out) {
    if ( has(seen, name) || !has(vulnerabilities, name) ) {
        return out;
    }
    seen[name] = true;
    var via = vulnerabilities[name].via || [];
    for (var i = 0, len = via.length; i < len; i++) {
        if ( typeof(via[i]) == 'string' ) {
            collect(vulnerabilities, via[i], trail.concat(via[i]), seen, out);
            continue;
        }
        out.push({
            package  : name,
            path     : trail,
            severity : via[i].severity,
            title    : via[i].title,
            url      : via[i].url,
            range    : via[i].range
        });
    }
    return out;
};

/**
 * Builds the report on the connector drivers and decides whether it fails.
 *
 * npm audits the lockfile. A driver absent from it and from `node_modules` has no
 * code to audit: it is reported as `missing` and does not fail the audit. One that
 * is installed all the same was not audited: `unlocked`, which fails. A finding on a
 * copy nested under another package is left out when the project's own copy, the one
 * gina loads, is a different one.
 *
 * @memberof module:gina/lib/cmd/connector/inc/audit-report
 * @param   {object}   vulnerabilities - From parseNpmAudit()
 * @param   {string[]} drivers         - npm package names; duplicates are dropped
 * @param   {object}   lock            - The parsed package-lock.json
 * @param   {string}   level           - One of LEVELS: the lowest severity that fails
 * @param   {string[]} [installed]     - The drivers found in the project's `node_modules`
 * @returns {{fail: boolean, drivers: Array<{name: string, version: string|null, status: string, severity: string|null, fix: object|boolean|null, advisories: object[]}>}}
 *
 * @example
 * buildReport(audit.vulnerabilities, ['mysql2'], lock, 'high');
 * // { fail: true, drivers: [ { name: 'mysql2', status: 'vulnerable', severity: 'high', ... } ] }
 */
var buildReport = function(vulnerabilities, drivers, lock, level, installed) {
    var report   = { fail: false, drivers: [] };
    var packages = (lock && lock.packages) || {};
    var legacy   = (lock && lock.dependencies) || {};   // lockfileVersion 1
    var names    = drivers.filter(function(name, i) { return drivers.indexOf(name) === i; }).sort();

    for (var i = 0, len = names.length; i < len; i++) {
        var name  = names[i], key = 'node_modules/' + name;
        var entry = has(packages, key) ? packages[key] : ( has(legacy, name) ? legacy[name] : null );
        var row   = { name: name, version: entry ? (entry.version || null) : null, status: 'clean', severity: null, fix: null, advisories: [] };

        var found = has(vulnerabilities, name) ? vulnerabilities[name] : null;
        if ( found && entry && Array.isArray(found.nodes) && found.nodes.indexOf(key) < 0 ) {
            found = null;
        }
        if ( found ) {
            row.status     = 'vulnerable';
            row.severity   = found.severity;
            row.fix        = ( typeof(found.fixAvailable) == 'undefined' ) ? null : found.fixAvailable;
            row.advisories = collect(vulnerabilities, name, [name], {}, []);
            if ( rank(found.severity) >= rank(level) ) {
                report.fail = true;
            }
        } else if ( !entry && installed && installed.indexOf(name) > -1 ) {
            row.status  = 'unlocked';
            report.fail = true;
        } else if ( !entry ) {
            row.status = 'missing';
        }
        report.drivers.push(row);
    }
    return report;
};

module.exports = {
    LEVELS         : LEVELS,
    detectLockfile : detectLockfile,
    parseNpmAudit  : parseNpmAudit,
    buildReport    : buildReport
};
