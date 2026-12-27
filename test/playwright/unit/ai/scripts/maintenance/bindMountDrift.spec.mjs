import {test, expect} from '@playwright/test';
import fsExtra        from 'fs-extra';
import os             from 'os';
import path           from 'path';

import {
    collectProjectBindMountFindings,
    evaluateBindMountDrift,
    observeProjectBindMounts,
    parseRenderedComposeBindMounts,
    renderComposeBindMounts
} from '../../../../../../ai/scripts/maintenance/bindMountDrift.mjs';
import {buildMigrationPlan, formatPlan} from '../../../../../../ai/scripts/maintenance/deploymentMigrationCore.mjs';
import {runRedeployPreflight}            from '../../../../../../ai/scripts/maintenance/redeployPreflight.mjs';

const silent = {error: () => {}, log: () => {}, warn: () => {}};

/**
 * @summary Builds a `docker inspect` container record with the given bind mounts.
 * @param {Object} options
 * @param {String} options.name
 * @param {String} options.service
 * @param {Object[]} [options.mounts]
 * @returns {Object}
 */
function makeContainer({name, service, mounts = []}) {
    return {
        Name  : `/${name}`,
        Config: {Labels: {'com.docker.compose.service': service}},
        Mounts: mounts.map(mount => ({
            Type       : mount.type || 'bind',
            Source     : mount.source,
            Destination: mount.target,
            RW         : mount.readOnly !== true
        }))
    }
}

/**
 * @summary A minimal plan input whose every field is valid, so a bind-mount finding is the only
 * thing that can change the verdict.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function createPlanInput(overrides = {}) {
    const service = name => [name, new Map([['NEO_REQ', 'value']])];

    return {
        observedEnvByService: Object.fromEntries(['mc-server', 'orchestrator', 'kb-server'].map(service)),
        observationByService: Object.fromEntries(['mc-server', 'orchestrator', 'kb-server'].map(name => [
            name,
            {inspected: true, configRead: true}
        ])),
        serviceScopes: Object.fromEntries(['mc-server', 'orchestrator', 'kb-server'].map(name => [name, new Set(['NEO_REQ'])])),
        census       : {
            profile                 : 'deploy/cloud/docker-compose.yml',
            requiredDeploymentInputs: ['NEO_REQ'],
            optionalOverrides       : [],
            secrets                 : [],
            forbiddenEnv            : {}
        },
        composeIdentity: {project: 'neo-local-agent-os', configFiles: ['/x/base.yml', '/x/overlay.yml']},
        deployedRevisions: {'mc-server': 'a'.repeat(40), orchestrator: 'a'.repeat(40), 'kb-server': 'a'.repeat(40)},
        targetRevision   : 'b'.repeat(40),
        ...overrides
    }
}

test.describe('evaluateBindMountDrift — clean binds', () => {
    test('a healthy directory bind (./ingress-local:/etc/caddy) is clean', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-ingress-1',
                service: 'ingress',
                mounts : [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: true}]
            })],
            pathExists: () => true
        });

        expect(findings).toEqual([])
    });

    test('Docker-internal mounts and Compose secrets are ignored, not flagged as missing', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-kb-server-1',
                service: 'kb-server',
                mounts : [
                    {source: '/var/lib/docker/containers/abc/resolv.conf', target: '/etc/resolv.conf'},
                    {source: '/var/lib/docker/containers/abc/hostname', target: '/etc/hostname'},
                    {source: '/var/lib/docker/containers/abc/hosts', target: '/etc/hosts'},
                    {source: '/run/secrets/mcp-auth-token', target: '/run/secrets/mcp-auth-token', readOnly: true}
                ]
            })],
            // Every source is reported absent; only the ignored mounts exist, so nothing is flagged.
            pathExists: () => false
        });

        expect(findings).toEqual([])
    });

    test('a named volume mount is not a bind mount and is never flagged', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-chroma-1',
                service: 'chroma',
                mounts : [{type: 'volume', source: '/var/lib/docker/volumes/chroma-data/_data', target: '/data'}]
            })],
            pathExists: () => false
        });

        expect(findings).toEqual([])
    });
});

test.describe('evaluateBindMountDrift — missing host bind source (#1794/#1798 deleted-inode failure mode)', () => {
    test('a running container whose host bind source was deleted is flagged with container, source and target', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-ingress-1',
                service: 'ingress',
                mounts : [{
                    source  : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                    target  : '/etc/caddy/Caddyfile',
                    readOnly: true
                }]
            })],
            pathExists: source => source !== '/repo/deploy/cloud/Caddyfile.local-agent-os',
            composeArgs: ['-f', 'deploy/cloud/docker-compose.yml', '-p', 'neo-local-agent-os']
        });

        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
            kind     : 'missing-host-bind-source',
            container: 'neo-local-agent-os-ingress-1',
            service  : 'ingress',
            source   : '/repo/deploy/cloud/Caddyfile.local-agent-os',
            target   : '/etc/caddy/Caddyfile'
        });
        expect(findings[0].remediation).toBe(
            'docker compose -f deploy/cloud/docker-compose.yml -p neo-local-agent-os up -d --no-deps --force-recreate ingress'
        )
    });

    test('the check inspects every container in the project, including non-Neo services', async () => {
        const calls = [],
              execFileFn = async (command, args) => {
                  calls.push({args, command});

                  if (args[0] === 'ps') {
                      return {stdout: 'ingress-id\nchroma-id\nmc-id\n'}
                  }

                  return {
                      stdout: JSON.stringify([
                          makeContainer({
                              name   : 'neo-local-agent-os-ingress-1',
                              service: 'ingress',
                              mounts : [{source: '/missing/Caddyfile.local-agent-os', target: '/etc/caddy/Caddyfile'}]
                          }),
                          makeContainer({
                              name   : 'neo-local-agent-os-chroma-1',
                              service: 'chroma',
                              mounts : [{type: 'volume', source: '/var/lib/docker/volumes/chroma-data/_data', target: '/data'}]
                          }),
                          makeContainer({
                              name   : 'neo-local-agent-os-mc-server-1',
                              service: 'mc-server',
                              mounts : [{source: '/present/kb-config.yaml', target: '/app/kb-config.yaml', readOnly: true}]
                          })
                      ])
                  }
              },
              result = await collectProjectBindMountFindings({
                  composeProject: 'neo-local-agent-os',
                  execFileFn,
                  pathExists    : source => source !== '/missing/Caddyfile.local-agent-os'
              });

        expect(result.observationError).toBeNull();
        expect(result.containerCount).toBe(3);
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]).toMatchObject({
            kind     : 'missing-host-bind-source',
            container: 'neo-local-agent-os-ingress-1',
            service  : 'ingress',
            source   : '/missing/Caddyfile.local-agent-os',
            target   : '/etc/caddy/Caddyfile'
        });

        // Read-only: only `ps` and `inspect` may appear; no lifecycle or exec verb.
        const argv = calls.flatMap(call => call.args);

        expect(calls.every(call => call.command === 'docker')).toBe(true);
        for (const forbidden of ['compose', 'create', 'exec', 'remove', 'restart', 'run', 'start', 'stop', 'up']) {
            expect(argv).not.toContain(forbidden)
        }
    });

    test('a missing host path on a non-recreated service is reported even when the rendered profile is unavailable', async () => {
        const result = await collectProjectBindMountFindings({
            composeProject: 'neo-local-agent-os',
            execFileFn    : async (command, args) => args[0] === 'ps'
                ? {stdout: 'ingress-id\n'}
                : {stdout: JSON.stringify([makeContainer({
                    name   : 'neo-local-agent-os-ingress-1',
                    service: 'ingress',
                    mounts : [{source: '/gone/Caddyfile.local-agent-os', target: '/etc/caddy/Caddyfile'}]
                })])},
            pathExists: () => false
        });

        expect(result.renderedError).toBeNull();
        expect(result.findings.map(finding => finding.kind)).toEqual(['missing-host-bind-source'])
    });
});

test.describe('evaluateBindMountDrift — mount-spec drift against the rendered Compose profile', () => {
    test('a non-recreated service whose live bind diverges from the rendered profile is flagged with a recreate hint', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-ingress-1',
                service: 'ingress',
                mounts : [{source: '/repo/deploy/cloud/Caddyfile.local-agent-os', target: '/etc/caddy/Caddyfile', readOnly: true}]
            })],
            renderedMountsByService: {
                ingress: [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: true}]
            },
            recreatedServices: ['mc-server', 'orchestrator', 'kb-server'],
            pathExists       : () => true,
            composeArgs      : ['-f', 'deploy/cloud/docker-compose.yml', '-f', 'deploy/cloud/docker-compose.local-agent-os.yml', '-p', 'neo-local-agent-os']
        });

        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
            kind     : 'bind-mount-drift',
            container: 'neo-local-agent-os-ingress-1',
            service  : 'ingress'
        });
        expect(findings[0].differences).toEqual(expect.arrayContaining([
            expect.objectContaining({kind: 'missing-live-mount', target: '/etc/caddy'}),
            expect.objectContaining({kind: 'unexpected-live-mount', target: '/etc/caddy/Caddyfile'})
        ]));
        expect(findings[0].remediation).toBe(
            'docker compose -f deploy/cloud/docker-compose.yml -f deploy/cloud/docker-compose.local-agent-os.yml -p neo-local-agent-os up -d --no-deps --force-recreate ingress'
        )
    });

    test('a service the migration WILL recreate is not flagged for drift', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-mc-server-1',
                service: 'mc-server',
                mounts : [{source: '/old/kb-config.yaml', target: '/app/kb-config.yaml', readOnly: true}]
            })],
            renderedMountsByService: {
                'mc-server': [{source: '/new/kb-config.yaml', target: '/app/kb-config.yaml', readOnly: true}]
            },
            recreatedServices: ['mc-server'],
            pathExists       : () => true
        });

        expect(findings).toEqual([])
    });

    test('matching source, target and read-only flag yields no drift', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-ingress-1',
                service: 'ingress',
                mounts : [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: true}]
            })],
            renderedMountsByService: {
                ingress: [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: true}]
            },
            recreatedServices: ['mc-server', 'orchestrator', 'kb-server'],
            pathExists       : () => true
        });

        expect(findings).toEqual([])
    });

    test('a read-only mismatch is reported as drift', () => {
        const findings = evaluateBindMountDrift({
            containers: [makeContainer({
                name   : 'neo-local-agent-os-ingress-1',
                service: 'ingress',
                mounts : [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: false}]
            })],
            renderedMountsByService: {
                ingress: [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: true}]
            },
            recreatedServices: ['mc-server'],
            pathExists       : () => true
        });

        expect(findings).toHaveLength(1);
        expect(findings[0].differences).toEqual([
            expect.objectContaining({kind: 'read-only-mismatch', target: '/etc/caddy'})
        ])
    });
});

test.describe('rendered Compose profile parsing and observation', () => {
    test('parseRenderedComposeBindMounts keeps bind mounts per service and drops volumes and secrets', () => {
        const mounts = parseRenderedComposeBindMounts({
            services: {
                ingress: {
                    volumes: [{
                        type     : 'bind',
                        source   : '/repo/deploy/cloud/ingress-local',
                        target   : '/etc/caddy',
                        read_only: true
                    }]
                },
                chroma: {
                    volumes: [{type: 'volume', source: 'chroma-data', target: '/data'}]
                },
                'kb-server': {
                    volumes: [
                        {type: 'bind', source: '/repo/deploy/cloud/kb-config.yaml', target: '/app/kb-config.yaml', read_only: true},
                        {type: 'bind', source: '/run/secrets/token', target: '/run/secrets/token', read_only: true}
                    ]
                }
            }
        });

        expect(mounts.ingress).toEqual([{
            source  : path.resolve('/repo/deploy/cloud/ingress-local'),
            target  : '/etc/caddy',
            readOnly: true
        }]);
        expect(mounts.chroma).toEqual([]);
        expect(mounts['kb-server']).toEqual([{
            source  : path.resolve('/repo/deploy/cloud/kb-config.yaml'),
            target  : '/app/kb-config.yaml',
            readOnly: true
        }])
    });

    test('renderComposeBindMounts asks Compose for a read-only JSON render including profiled services', async () => {
        const calls = [],
              result = await renderComposeBindMounts({
                  composeFiles  : ['deploy/cloud/docker-compose.yml', 'deploy/cloud/docker-compose.local-agent-os.yml'],
                  composeProject: 'neo-local-agent-os',
                  execFileFn    : async (command, args) => {
                      calls.push({args, command});

                      return {stdout: JSON.stringify({services: {ingress: {volumes: []}}})}
                  }
              });

        expect(result.error).toBeNull();
        expect(result.mountsByService).toEqual({ingress: []});
        expect(calls).toHaveLength(1);
        expect(calls[0].args).toEqual([
            'compose',
            '-f', 'deploy/cloud/docker-compose.yml',
            '-f', 'deploy/cloud/docker-compose.local-agent-os.yml',
            '-p', 'neo-local-agent-os',
            '--profile', '*',
            'config', '--format', 'json'
        ]);
        expect(calls[0].args).not.toContain('up')
    });

    test('a Docker failure becomes an unchecked note, never a throw or a mutation', async () => {
        const result = await observeProjectBindMounts({
            composeProject: 'neo-local-agent-os',
            execFileFn    : async () => { throw new Error('socket unavailable') }
        });

        expect(result.containers).toEqual([]);
        expect(result.error).toContain('socket unavailable')
    });
});

test.describe('migrateDeployment plan reports bind-mount drift and missing sources', () => {
    test('a missing host bind source blocks the plan with container, source, target and recreate step', () => {
        const plan = buildMigrationPlan(createPlanInput({
            bindMountFindings: [{
                kind       : 'missing-host-bind-source',
                container  : 'neo-local-agent-os-ingress-1',
                service    : 'ingress',
                source     : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                target     : '/etc/caddy/Caddyfile',
                remediation: 'docker compose -f deploy/cloud/docker-compose.yml -p neo-local-agent-os up -d --no-deps --force-recreate ingress'
            }]
        }));

        expect(plan.clean).toBe(false);

        const blocker = plan.blockers.find(entry => entry.kind === 'missing-host-bind-source');

        expect(blocker.key).toBe('ingress:/etc/caddy/Caddyfile');
        expect(blocker.reason).toContain('neo-local-agent-os-ingress-1');
        expect(blocker.reason).toContain('/repo/deploy/cloud/Caddyfile.local-agent-os');
        expect(blocker.reason).toContain('/etc/caddy/Caddyfile');
        expect(blocker.reason).toContain('--force-recreate ingress')
    });

    test('drift on a non-recreated service blocks the plan, naming the service and targeted recreate step', () => {
        const plan = buildMigrationPlan(createPlanInput({
            bindMountFindings: [{
                kind       : 'bind-mount-drift',
                container  : 'neo-local-agent-os-ingress-1',
                service    : 'ingress',
                differences: [{kind: 'missing-live-mount', target: '/etc/caddy', renderedSource: '/repo/deploy/cloud/ingress-local'}],
                remediation: 'docker compose -f deploy/cloud/docker-compose.yml -p neo-local-agent-os up -d --no-deps --force-recreate ingress'
            }]
        }));

        expect(plan.clean).toBe(false);

        const blocker = plan.blockers.find(entry => entry.kind === 'bind-mount-drift');

        expect(blocker.key).toBe('ingress');
        expect(blocker.reason).toContain("service 'ingress'");
        expect(blocker.reason).toContain('--force-recreate ingress');

        const report = formatPlan(plan);

        expect(report).toContain('bind-mount-drift');
        expect(report).toContain('--force-recreate ingress')
    });

    test('bind-mount unchecked notes travel into NOT VERIFIED', () => {
        const plan = buildMigrationPlan(createPlanInput({
            bindMountUnchecked: ['bind-mount host-path check: NOT evaluated — socket unavailable']
        }));

        expect(plan.clean).toBe(true);
        expect(plan.unchecked).toContain('bind-mount host-path check: NOT evaluated — socket unavailable')
    });
});

test.describe('redeployPreflight surfaces bind-mount findings read-only', () => {
    let workRoot;

    test.beforeEach(() => {
        workRoot = fsExtra.mkdtempSync(path.join(os.tmpdir(), 'neo-preflight-bind-'));
    });

    test.afterEach(() => {
        fsExtra.removeSync(workRoot);
    });

    test('a missing host bind source is surfaced loudly and carried in the result', async () => {
        const warnings = [],
              logger   = {...silent, warn: message => warnings.push(message)},
              result   = await runRedeployPreflight({
                  backupRoot         : path.join(workRoot, 'backups'),
                  bindMountProbeFn   : async () => ({
                      findings: [{
                          kind       : 'missing-host-bind-source',
                          container  : 'neo-local-agent-os-ingress-1',
                          service    : 'ingress',
                          source     : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                          target     : '/etc/caddy/Caddyfile',
                          remediation: 'docker compose -f deploy/cloud/docker-compose.yml -p neo-local-agent-os up -d --no-deps --force-recreate ingress'
                      }],
                      uncheckedNotes: []
                  }),
                  composeProject     : 'neo-local-agent-os',
                  initializeRequested: false,
                  logger,
                  probeFn            : async () => ({
                      code                    : 'RESTORABLE',
                      reason                  : 'verified',
                      priorStateEvidence      : true,
                      recoverySourceAuthorized: true,
                      restorable              : true
                  })
              });

        expect(result.bindMountFindings).toHaveLength(1);
        expect(result.bindMountFindings[0]).toMatchObject({
            kind     : 'missing-host-bind-source',
            container: 'neo-local-agent-os-ingress-1',
            service  : 'ingress',
            source   : '/repo/deploy/cloud/Caddyfile.local-agent-os',
            target   : '/etc/caddy/Caddyfile'
        });
        expect(warnings.some(message => message.includes('missing-host-bind-source') || message.includes('absent on disk'))).toBe(true);
        expect(warnings.some(message => message.includes('--force-recreate ingress'))).toBe(true)
    });

    test('preflight bind-mount observation is read-only — no container lifecycle verb is invoked', async () => {
        const calls = [];

        await runRedeployPreflight({
            backupRoot         : path.join(workRoot, 'backups'),
            bindMountProbeFn   : async ({composeProject}) => collectProjectBindMountFindings({
                composeProject,
                execFileFn: async (command, args) => {
                    calls.push({args, command});

                    if (args[0] === 'ps') {
                        return {stdout: 'ingress-id\n'}
                    }

                    return {stdout: JSON.stringify([makeContainer({
                        name   : 'neo-local-agent-os-ingress-1',
                        service: 'ingress',
                        mounts : [{source: '/present/ingress-local', target: '/etc/caddy', readOnly: true}]
                    })])}
                },
                pathExists: () => true
            }),
            composeProject     : 'neo-local-agent-os',
            initializeRequested: false,
            logger             : silent,
            probeFn            : async () => ({
                code                    : 'RESTORABLE',
                reason                  : 'verified',
                priorStateEvidence      : true,
                recoverySourceAuthorized: true,
                restorable              : true
            })
        });

        expect(calls.length).toBeGreaterThan(0);

        const argv = calls.flatMap(call => call.args);

        for (const forbidden of ['compose', 'create', 'exec', 'remove', 'restart', 'run', 'start', 'stop', 'up']) {
            expect(argv).not.toContain(forbidden)
        }
    });
});
