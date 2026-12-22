import {setup} from '../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'TenantFamilyRosterMountTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}     from '@playwright/test';
import {execFileSync}     from 'node:child_process';
import fs                 from 'node:fs';
import os                 from 'node:os';
import path               from 'node:path';
import {load as loadYaml} from 'js-yaml';
import Neo                from 'neo.mjs/src/Neo.mjs';
import * as core          from 'neo.mjs/src/core/_export.mjs';
import                                       'neo.mjs/src/manager/Instance.mjs';
import {createTenantRosterSeatFamilyService}                      from '../../../../../ai/services/fleet/familyManualAct.mjs';
import {createTenantFamilyResolver, readTenantFamilyRosterSource} from '../../../../../ai/services/graph/tenantFamilyRoster.mjs';

const
    repoRoot        = path.resolve(process.cwd()),
    cloudDir        = path.join(repoRoot, 'deploy/cloud'),
    localOverlay    = path.join(cloudDir, 'docker-compose.local-agent-os.yml'),
    ENV_NAME        = 'NEO_TENANT_FAMILY_ROSTER_PATH',
    SOURCE_VAR      = 'NEO_TENANT_FAMILY_ROSTER_HOST_DIR',
    TARGET_DIR      = '/app/tenant-family-roster',
    TARGET_FILE     = `${TARGET_DIR}/tenant-family-roster.json`,
    READER_SERVICES = ['kb-server', 'mc-server', 'orchestrator'],
    WRITER_SERVICE  = 'fleet-server',
    ALL_SERVICES    = [...READER_SERVICES, WRITER_SERVICE],
    otherProfiles   = fs.readdirSync(cloudDir).filter(
        name => /^docker-compose.*\.yml$/.test(name) && name !== 'docker-compose.local-agent-os.yml'
    );

const readCompose = file => loadYaml(fs.readFileSync(file, 'utf8').replace(/!override\b/g, ''));

/**
 * @summary Whether the `docker compose` CLI is available on this host.
 * @returns {Boolean}
 */
function composeCliAvailable() {
    try {
        execFileSync('docker', ['compose', 'version'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
        return true
    } catch {
        return false
    }
}

/**
 * @summary Renders the local canonical Agent OS overlay through `docker compose config --format json`.
 * @param {Object} [env]
 * @returns {Object}
 */
function renderLocalCompose(env = {}) {
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-roster-compose-'));

    try {
        const envFile = path.join(fixtureDir, 'local.env');

        fs.writeFileSync(envFile, Object.entries({
            NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: fixtureDir,
            ...env
        }).map(([key, value]) => `${key}=${value}`).join('\n'));

        return JSON.parse(execFileSync('docker', [
            'compose', '--env-file', envFile,
            '-f', 'docker-compose.yml',
            '-f', 'docker-compose.local-agent-os.yml',
            '--profile', 'cloud',
            '--profile', 'fleet',
            '--profile', 'ingress',
            'config', '--format', 'json'
        ], {
            cwd     : cloudDir,
            encoding: 'utf8',
            env     : {PATH: process.env.PATH, HOME: process.env.HOME},
            stdio   : ['ignore', 'pipe', 'pipe']
        }))
    } finally {
        fs.rmSync(fixtureDir, {recursive: true, force: true})
    }
}

/**
 * @summary All four Brain services in the local canonical Agent OS overlay bind a dedicated
 * host roster directory (`create_host_path: false`), never a single file or the host `brain/`
 * root, so `writeRosterAtomic` replaces the file cleanly without `EBUSY` or stale-inode pinning.
 */
test.describe('local Agent OS tenant-family-roster directory bind (#2510)', () => {
    const doc = readCompose(localOverlay);

    test('all four services set NEO_TENANT_FAMILY_ROSTER_PATH inside one dedicated directory bind with least-privilege modes and create_host_path: false', () => {
        for (const serviceName of ALL_SERVICES) {
            const
                service  = doc.services?.[serviceName] || {},
                envValue = service.environment?.[ENV_NAME],
                binds    = (service.volumes || []).filter(entry => typeof entry === 'object' && entry.type === 'bind'),
                roster   = binds.filter(entry => entry.target === TARGET_DIR);

            expect(envValue, `${serviceName} must set ${ENV_NAME}`).toBe(TARGET_FILE);
            expect(roster, `${serviceName} must bind ${TARGET_DIR} once`).toHaveLength(1);
            expect(roster[0].target, `${serviceName} must bind the directory, never the file`).toBe(path.posix.dirname(envValue));
            expect(roster[0].source, `${serviceName} source must use ${SOURCE_VAR} with a dedicated directory default`)
                .toBe(`\${${SOURCE_VAR}:-\${HOME}/.neo-ai/tenant-family-roster}`);
            expect(roster[0].read_only, `${serviceName} read_only mode`).toBe(serviceName !== WRITER_SERVICE);
            expect(roster[0].bind?.create_host_path, `${serviceName} must fail closed when host dir is absent`).toBe(false)
        }
    });

    test('rendered docker compose config maps NEO_TENANT_FAMILY_ROSTER_HOST_DIR across all four services without single-file binds', () => {
        test.skip(!composeCliAvailable(), 'docker compose CLI unavailable');

        const
            hostDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-roster-host-dir-')),
            rendered = (() => {
                try {
                    return renderLocalCompose({[SOURCE_VAR]: hostDir})
                } finally {
                    fs.rmSync(hostDir, {recursive: true, force: true})
                }
            })();

        for (const serviceName of ALL_SERVICES) {
            const
                service = rendered.services?.[serviceName],
                binds   = (service?.volumes || []).filter(entry => entry.type === 'bind' && entry.target === TARGET_DIR);

            expect(service?.environment?.[ENV_NAME], `${serviceName} rendered ${ENV_NAME}`).toBe(TARGET_FILE);
            expect(binds, `${serviceName} rendered directory bind`).toHaveLength(1);
            expect(binds[0].source).toBe(hostDir);
            expect(binds[0].bind?.create_host_path).toBe(false);
            expect(Boolean(binds[0].read_only)).toBe(serviceName !== WRITER_SERVICE)
        }
    });

    test('atomic writeRosterAtomic replacement inside the bound directory updates the file inode and is immediately visible to readTenantFamilyRosterSource', async () => {
        const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-roster-atomic-'));

        try {
            const
                rosterPath = path.join(hostDir, 'tenant-family-roster.json'),
                target     = {planeId: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data'},
                seatDef    = {
                    id                : 'seat-alpha',
                    githubUsername    : 'seat-alpha',
                    bindingIncarnation: 'inc-alpha-1',
                    publicationSubject: {
                        provider       : 'github',
                        providerBaseUrl: 'https://api.github.com',
                        providerUserId : '90001'
                    }
                },
                registry   = {
                    getDefinition  : id => id === seatDef.id ? seatDef : null,
                    listDefinitions: () => [seatDef],
                    operatesSeat   : (principal, id) => ({operates: principal === 'owner:conn-1:1' && id === seatDef.id})
                };

            // Missing file inside an existing bound directory fails closed as tenant-roster-missing.
            expect(readTenantFamilyRosterSource({rosterPath})).toMatchObject({
                state: 'unavailable',
                code : 'tenant-roster-missing'
            });

            fs.writeFileSync(rosterPath, JSON.stringify({version: 1, seats: []}, null, 2) + '\n', {mode: 0o600});
            const initialInode = fs.statSync(rosterPath).ino;

            expect(readTenantFamilyRosterSource({rosterPath})).toMatchObject({
                state : 'available',
                roster: {version: 1, seats: []}
            });

            const service = createTenantRosterSeatFamilyService({
                target,
                rosterPath,
                registry,
                clock            : () => Date.parse('2026-12-22T10:55:00.000Z'),
                createOperationId: () => 'op-confirm-1'
            });

            const detail = await service.readSeatFamilyDetail({seatId: 'seat-alpha'}, {ownerPrincipal: 'owner:conn-1:1'});
            expect(detail.state).toBe('unconfirmed-seat');

            const confirmed = await service.confirmSeatFamily({
                seatId          : 'seat-alpha',
                target,
                selection       : detail.selection,
                retryToken      : 'retry-alpha-1',
                family          : 'gemini',
                newFamily       : true,
                model           : 'gemini-4-neon',
                unattestedReason: null
            }, {ownerPrincipal: 'owner:conn-1:1'});

            expect(confirmed.status).toBe('accepted');

            const afterStat = fs.statSync(rosterPath);
            expect(afterStat.ino, 'writeRosterAtomic must replace via temp-file + renameSync').not.toBe(initialInode);
            expect(afterStat.mode & 0o777, 'non-secret roster inside 0700 dir stays readable by host seats after Linux container-root writes').toBe(0o644);
            expect(fs.readdirSync(hostDir)).toEqual(['tenant-family-roster.json']);

            const observed = readTenantFamilyRosterSource({rosterPath});
            expect(observed.state).toBe('available');
            expect(observed.roster.seats).toHaveLength(1);
            expect(observed.roster.seats[0]).toMatchObject({
                identityId   : '@seat-alpha',
                login        : 'seat-alpha',
                initialFamily: 'gemini',
                initialModel : 'gemini-4-neon'
            });

            const resolver = createTenantFamilyResolver({source: observed});
            expect(resolver.classifyIdentity('@seat-alpha')).toMatchObject({
                status: 'classified',
                family: 'gemini'
            })
        } finally {
            fs.rmSync(hostDir, {recursive: true, force: true})
        }
    });

    test('no other compose profile mounts /app/tenant-family-roster', () => {
        for (const name of otherProfiles) {
            const services = readCompose(path.join(cloudDir, name)).services || {};

            for (const [serviceKey, service] of Object.entries(services)) {
                for (const entry of service?.volumes || []) {
                    const entryTarget = typeof entry === 'string' ? entry.split(':')[1] : entry?.target;

                    expect(entryTarget, `${name}: ${serviceKey} must not mount ${TARGET_DIR}`).not.toBe(TARGET_DIR)
                }
            }
        }
    });

    test('DeploymentCookbook.md and local-agent-os README document the host directory coordinate', () => {
        const
            cookbook = fs.readFileSync(path.join(repoRoot, 'learn/agentos/DeploymentCookbook.md'), 'utf8'),
            runbook  = fs.readFileSync(path.join(repoRoot, 'ai/scripts/lifecycle/local-agent-os/README.md'), 'utf8');

        for (const docText of [cookbook, runbook]) {
            expect(docText).toContain(SOURCE_VAR);
            expect(docText).toContain(ENV_NAME);
            expect(docText).toContain('tenant-family-roster')
        }
    })
});
