/**
 * #CN14 — lib/cmd/connector/inc/audit-report.js, the decisions of `connector:audit`.
 *
 * The fixture is the unedited output of `npm audit --json` (npm 11.19.1) on a project that
 * declares mysql2 3.9.7 (four advisories of its own), couchbase 3.2.0 (vulnerable only
 * through its dependency parse-duration) and ioredis 5.4.1 (clean).
 *
 *   01 detectLockfile(): the probe order, Bun's text lockfile, no lockfile
 *   02 parseNpmAudit(): the fixture reads; whatever cannot be read is an error, never clean
 *   03 buildReport(): own and inherited advisories, clean and missing drivers, the threshold
 *   04 buildReport(): shapes that must not hang, throw or pass (a cycle, an unknown severity,
 *      a package named after an Object.prototype member)
 *   05 buildReport(): what the lockfile does not cover (a driver installed without an entry,
 *      a vulnerable copy that is not the one the project loads)
 */

'use strict';

var fs     = require('fs');
var path   = require('path');
var { describe, it } = require('node:test');
var assert = require('node:assert/strict');

var FW      = require('../fw');
var audit   = require(path.join(FW, 'lib/cmd/connector/inc/audit-report.js'));
var FIXTURE = fs.readFileSync(path.join(__dirname, '../fixtures/connector-audit/npm-audit.json'), 'utf8');

var LOCK = { lockfileVersion: 3, packages: {
    ''                            : { name: 'audit-probe' },
    'node_modules/mysql2'         : { version: '3.9.7' },
    'node_modules/couchbase'      : { version: '3.2.0' },
    'node_modules/ioredis'        : { version: '5.4.1' },
    'node_modules/parse-duration' : { version: '1.1.2' }
} };

/**
 * The report row of one driver, from the fixture.
 *
 * @inner
 * @param {string} name
 * @param {string} [level]
 * @returns {{fail: boolean, row: object}}
 */
function one(name, level) {
    var r = audit.buildReport(audit.parseNpmAudit(FIXTURE).vulnerabilities, [name], LOCK, level || 'high');
    assert.equal(r.drivers.length, 1);
    return { fail: r.fail, row: r.drivers[0] };
}

describe('01 - detectLockfile()', function () {

    it('reads npm from package-lock.json', function () {
        assert.equal(audit.detectLockfile(['package.json', 'package-lock.json']).pm, 'npm');
    });

    [['bun.lockb', 'bun'], ['bun.lock', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn']].forEach(function (c) {
        it(c[0] + ' is ' + c[1] + ', also beside a package-lock.json', function () {
            assert.equal(audit.detectLockfile([c[0]]).pm, c[1]);
            assert.equal(audit.detectLockfile(['package-lock.json', c[0]]).pm, c[1]);
            assert.ok(audit.detectLockfile([c[0]]).audit.indexOf(c[1]) === 0);
        });
    });

    it('npm-shrinkwrap.json is npm, and comes first: npm reads it before package-lock.json', function () {
        assert.equal(audit.detectLockfile(['npm-shrinkwrap.json']).pm, 'npm');
        assert.equal(audit.detectLockfile(['package-lock.json', 'npm-shrinkwrap.json']).file, 'npm-shrinkwrap.json');
    });

    it('returns null without a lockfile', function () {
        assert.equal(audit.detectLockfile(['package.json']), null);
    });
});

describe('02 - parseNpmAudit()', function () {

    it('reads the fixture', function () {
        var r = audit.parseNpmAudit(FIXTURE);
        assert.equal(r.error, null);
        assert.deepEqual(Object.keys(r.vulnerabilities).sort(), ['couchbase', 'mysql2', 'parse-duration']);
    });

    it('reports npm\'s own error with its code', function () {
        var r = audit.parseNpmAudit('{"error":{"code":"ENOLOCK","summary":"This command requires an existing lockfile."}}');
        assert.equal(r.error, 'ENOLOCK: This command requires an existing lockfile.');
        assert.equal(r.vulnerabilities, null);
    });

    it('reports the message npm prints when the registry does not answer', function () {
        // npm 11.19.1, --registry set to a closed port
        var r = audit.parseNpmAudit('{"message":"request to http://127.0.0.1:9/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED 127.0.0.1:9","error":{"summary":"","detail":""}}');
        assert.match(r.error, /ECONNREFUSED/);
        assert.equal(r.vulnerabilities, null);
    });

    var unreadable = {
        'an empty output'              : '',
        'text'                         : 'npm ERR! network',
        'null'                         : 'null',
        'an error without a code'      : '{"error":{}}',
        'the npm 6 report'             : '{"advisories":{},"metadata":{}}',
        'another report version'       : '{"auditReportVersion":3,"vulnerabilities":{}}',
        'a report without the block'   : '{"auditReportVersion":2,"metadata":{}}'
    };
    Object.keys(unreadable).forEach(function (label) {
        it('fails closed on ' + label, function () {
            var r = audit.parseNpmAudit(unreadable[label]);
            assert.equal(typeof r.error, 'string');
            assert.ok(r.error.length > 0);
            assert.equal(r.vulnerabilities, null);
        });
    });

    it('CONTROL: an empty but well-formed report is not an error', function () {
        assert.equal(audit.parseNpmAudit('{"auditReportVersion":2,"vulnerabilities":{}}').error, null);
    });
});

describe('03 - buildReport() on the fixture', function () {

    it('mysql2: its own four advisories', function () {
        var r = one('mysql2');
        assert.equal(r.fail, true);
        assert.equal(r.row.status, 'vulnerable');
        assert.equal(r.row.version, '3.9.7');
        assert.equal(r.row.severity, 'high');
        assert.equal(r.row.fix.isSemVerMajor, false);
        assert.equal(r.row.advisories.length, 4);
        r.row.advisories.forEach(function (a) {
            assert.deepEqual(a.path, ['mysql2']);
            assert.match(a.url, /GHSA-/);
        });
    });

    it('couchbase: the advisory it inherits, with the path to it', function () {
        var r = one('couchbase');
        assert.equal(r.fail, true);
        assert.equal(r.row.advisories.length, 1);
        assert.deepEqual(r.row.advisories[0].path, ['couchbase', 'parse-duration']);
        assert.equal(r.row.advisories[0].package, 'parse-duration');
        assert.equal(r.row.fix.isSemVerMajor, true);
    });

    it('ioredis: clean', function () {
        var r = one('ioredis');
        assert.equal(r.fail, false);
        assert.deepEqual(r.row, { name: 'ioredis', version: '5.4.1', status: 'clean', severity: null, fix: null, advisories: [] });
    });

    it('a driver absent from the lockfile is missing, not clean', function () {
        var r = one('pg');
        assert.equal(r.fail, false);
        assert.equal(r.row.status, 'missing');
        assert.equal(r.row.version, null);
    });

    it('a high finding fails at every level up to high, and passes at critical', function () {
        ['info', 'low', 'moderate', 'high'].forEach(function (level) {
            assert.equal(one('mysql2', level).fail, true, level);
        });
        assert.equal(one('mysql2', 'critical').fail, false);
        assert.equal(one('mysql2', 'critical').row.status, 'vulnerable', 'still reported');
    });

    it('drops duplicates, sorts, and leaves out packages that are not drivers', function () {
        var r = audit.buildReport(audit.parseNpmAudit(FIXTURE).vulnerabilities, ['mysql2', 'ioredis', 'mysql2'], LOCK, 'high');
        assert.deepEqual(r.drivers.map(function (d) { return d.name; }), ['ioredis', 'mysql2']);
    });

    it('reads the installed version from a lockfileVersion 1 file', function () {
        var r = audit.buildReport({}, ['pg'], { lockfileVersion: 1, dependencies: { pg: { version: '8.0.0' } } }, 'high');
        assert.deepEqual([r.drivers[0].status, r.drivers[0].version], ['clean', '8.0.0']);
    });
});

describe('04 - buildReport() on hostile shapes', function () {

    var advisory = { severity: 'high', title: 't', url: 'u', range: '*' };

    it('a dependency cycle ends, and lists the advisory once', function () {
        var r = audit.buildReport({
            a: { severity: 'high', via: ['b'] },
            b: { severity: 'high', via: ['a', advisory] }
        }, ['a'], {}, 'high');
        assert.equal(r.fail, true);
        assert.equal(r.drivers[0].advisories.length, 1);
    });

    it('an unknown severity fails, even at critical', function () {
        assert.equal(audit.buildReport({ a: { severity: 'catastrophic', via: [] } }, ['a'], {}, 'critical').fail, true);
        assert.equal(audit.buildReport({ a: { via: [] } }, ['a'], {}, 'critical').fail, true);
    });

    it('a driver named after an Object.prototype member is not found by inheritance', function () {
        var r = audit.buildReport({}, ['constructor'], { packages: {} }, 'high');
        assert.equal(r.drivers[0].status, 'missing');
        assert.equal(r.fail, false);
    });
});

describe('05 - buildReport(): what the lockfile does not cover', function () {

    it('a driver installed without a lockfile entry was not audited: it fails', function () {
        var r = audit.buildReport({}, ['pg'], LOCK, 'critical', ['pg']);
        assert.equal(r.drivers[0].status, 'unlocked');
        assert.equal(r.fail, true);
    });

    it('CONTROL: installed and in the lockfile is clean', function () {
        var r = audit.buildReport({}, ['ioredis'], LOCK, 'high', ['ioredis']);
        assert.equal(r.drivers[0].status, 'clean');
        assert.equal(r.fail, false);
    });

    var nested = { mysql2: { severity: 'high', via: [{ severity: 'high', title: 't', url: 'u', range: '<3.9.8' }],
        nodes: ['node_modules/some-orm/node_modules/mysql2'], fixAvailable: true } };

    it('a vulnerable copy nested under another package is not the driver the project loads', function () {
        var r = audit.buildReport(nested, ['mysql2'], LOCK, 'high');
        assert.equal(r.drivers[0].status, 'clean');
        assert.equal(r.fail, false);
    });

    it('that nested copy still counts when the lockfile holds no top-level one', function () {
        var r = audit.buildReport(nested, ['mysql2'], { packages: {} }, 'high');
        assert.equal(r.drivers[0].status, 'vulnerable');
        assert.equal(r.fail, true);
    });
});
