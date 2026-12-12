import {test, expect} from '@playwright/test';
import fsExtra        from 'fs-extra';
import os             from 'node:os';
import path           from 'node:path';

import {
    BIND_MOUNT_PROBE_STATE,
    evaluateBindMountDrift,
    evaluateMissingBindMountSources,
    extractRenderedBindMounts,
    formatRecreateServiceCommand,
    observeProjectContainerBindMounts,
    renderComposeBindMounts
} from '../../../../../../ai/scripts/maintenance/containerBindMounts.mjs';

const FORBIDDEN_DOCKER_VERBS = ['create', 'down', 'exec', 'kill', 'pause', 'remove', 'restart', 'rm', 'run', 'start', 'stop', 'up'];

test.describe('container bind-mount integrity and Compose drift (#2104)', () => {
    let workRoot;

    test.beforeEach(() => {
        workRoot = fsExtra.mkdtempSync(path.join(os.tmpdir(), 'neo-bind-mounts-'));
    });

    test.afterEach(() => {
        fsExtra.removeSync(workRoot);
    });

    test('healthy directory bind (./ingress-local:/etc/caddy) and named volumes evaluate clean', () => {
        const ingressDir = path.join(workRoot, 'deploy/cloud/ingress-local');

        fsExtra.ensureDirSync(ingressDir);
        fsExtra.writeFileSync(path.join(ingressDir, 'Caddyfile'), ':8080 { respond "ok" 200 }\n');

        const containers = [
            {
                containerName: 'neo-local-agent-os-ingress-1',
                service      : 'ingress',
                mounts       : [
                    {Type: 'bind', Source: ingressDir, Destination: '/etc/caddy', RW: false}
                ]
            },
            {
                containerName: 'neo-local-agent-os-chroma-1',
                service      : 'chroma',
                mounts       : [
                    {Type: 'volume', Name: 'neo-local-agent-os_chroma-data', Destination: '/data', RW: true}
                ]
            }
        ];

        const renderedByService = extractRenderedBindMounts({
            services: {
                ingress: {
                    volumes: [{type: 'bind', source: ingressDir, target: '/etc/caddy', read_only: true}]
                },
                chroma: {
                    volumes: [{type: 'volume', source: 'chroma-data', target: '/data'}]
                }
            }
        });

        const result = evaluateBindMountDrift({
            observedContainers: containers,
            renderedByService,
            recreatedServices : ['mc-server', 'orchestrator', 'kb-server'],
            composeIdentity   : {
                project    : 'neo-local-agent-os',
                configFiles: ['/brain/deploy/cloud/docker-compose.yml', '/brain/deploy/cloud/docker-compose.local-agent-os.yml']
            }
        });

        expect(result.clean).toBe(true);
        expect(result.checkedContainers).toBe(2);
        expect(result.checkedBindMounts).toBe(1);
        expect(result.missing).toEqual([]);
        expect(result.drift).toEqual([]);
    });

    test('deleted host bind path reproduces the #1794/#1798 ingress ExitCode 127 failure mode', () => {
        const deletedCaddyfile = path.join(workRoot, 'deploy/cloud/Caddyfile.local-agent-os'),
              existingKbConfig = path.join(workRoot, 'deploy/cloud/kb-config.yaml');

        fsExtra.ensureDirSync(path.dirname(existingKbConfig));
        fsExtra.writeFileSync(existingKbConfig, 'tenants: []\n');

        const composeIdentity = {
            project    : 'neo-local-agent-os',
            configFiles: [
                path.join(workRoot, 'deploy/cloud/docker-compose.yml'),
                path.join(workRoot, 'deploy/cloud/docker-compose.local-agent-os.yml')
            ]
        };

        const report = evaluateMissingBindMountSources([
            {
                containerName: '/neo-local-agent-os-kb-server-1',
                service      : 'kb-server',
                mounts       : [{Type: 'bind', Source: existingKbConfig, Destination: '/app/kb-config.yaml', RW: false}]
            },
            {
                containerName: '/neo-local-agent-os-ingress-1',
                service      : 'ingress',
                mounts       : [{Type: 'bind', Source: deletedCaddyfile, Destination: '/etc/caddy/Caddyfile', RW: false}]
            },
            {
                containerName: '/neo-local-agent-os-chroma-1',
                service      : 'chroma',
                mounts       : [{Type: 'volume', Name: 'chroma-data', Destination: '/data', RW: true}]
            }
        ], {composeIdentity});

        expect(report.clean).toBe(false);
        expect(report.checkedContainers).toBe(3);
        expect(report.checkedBindMounts).toBe(2);
        expect(report.missing).toEqual([
            {
                containerName  : 'neo-local-agent-os-ingress-1',
                service        : 'ingress',
                source         : deletedCaddyfile,
                destination    : '/etc/caddy/Caddyfile',
                readOnly       : true,
                recreateCommand: formatRecreateServiceCommand('ingress', composeIdentity)
            }
        ]);
        expect(report.missing[0].recreateCommand).toContain('up -d --no-deps --force-recreate ingress');
    });

    test('live bind-mount drift on non-recreated services (ingress, chroma) surfaces targeted recreate steps', () => {
        const oldCaddyfile  = path.join(workRoot, 'deploy/cloud/Caddyfile.local-agent-os'),
              newIngressDir = path.join(workRoot, 'deploy/cloud/ingress-local'),
              chromaExtra   = path.join(workRoot, 'legacy-chroma.yaml'),
              secretFile    = path.join(workRoot, 'mcp-auth-token');

        fsExtra.ensureDirSync(newIngressDir);
        fsExtra.writeFileSync(oldCaddyfile, ':8080\n');
        fsExtra.writeFileSync(chromaExtra, 'persist_path: /data\n');
        fsExtra.writeFileSync(secretFile, 'token\n');

        const composeIdentity = {
            project    : 'neo-local-agent-os',
            configFiles: ['/brain/deploy/cloud/docker-compose.yml', '/brain/deploy/cloud/docker-compose.local-agent-os.yml']
        };

        const renderedByService = extractRenderedBindMounts({
            secrets: {
                'mcp-auth-token': {file: secretFile}
            },
            services: {
                'mc-server': {
                    secrets: [{source: 'mcp-auth-token'}],
                    volumes: [{type: 'bind', source: newIngressDir, target: '/app/extra', read_only: true}]
                },
                ingress: {
                    volumes: [{type: 'bind', source: newIngressDir, target: '/etc/caddy', read_only: true}]
                },
                chroma: {
                    volumes: [{type: 'volume', source: 'chroma-data', target: '/data'}]
                }
            }
        });

        // mc-server carries its secret bind + a stale volume bind, but because mc-server is in the
        // recreated cohort, drift checks focus on non-recreated services (ingress, chroma).
        const result = evaluateBindMountDrift({
            observedContainers: [
                {
                    containerName: 'neo-local-agent-os-mc-server-1',
                    service      : 'mc-server',
                    mounts       : [
                        {Type: 'bind', Source: secretFile, Destination: '/run/secrets/mcp-auth-token', RW: false}
                    ]
                },
                {
                    containerName: 'neo-local-agent-os-ingress-1',
                    service      : 'ingress',
                    mounts       : [
                        {Type: 'bind', Source: oldCaddyfile, Destination: '/etc/caddy/Caddyfile', RW: false}
                    ]
                },
                {
                    containerName: 'neo-local-agent-os-chroma-1',
                    service      : 'chroma',
                    mounts       : [
                        {Type: 'bind', Source: chromaExtra, Destination: '/config.yaml', RW: false}
                    ]
                }
            ],
            renderedByService,
            recreatedServices: ['mc-server', 'orchestrator', 'kb-server'],
            composeIdentity
        });

        expect(result.clean).toBe(false);
        expect(result.missing).toEqual([]);
        expect(result.drift.map(entry => entry.service)).toEqual(['ingress', 'chroma']);

        const ingressDrift = result.drift[0];

        expect(ingressDrift.containerName).toBe('neo-local-agent-os-ingress-1');
        expect(ingressDrift.extraInLive).toEqual([{source: oldCaddyfile, destination: '/etc/caddy/Caddyfile', readOnly: true}]);
        expect(ingressDrift.missingFromLive).toEqual([{source: newIngressDir, destination: '/etc/caddy', readOnly: true}]);
        expect(ingressDrift.recreateCommand).toBe(
            'docker compose -p neo-local-agent-os -f /brain/deploy/cloud/docker-compose.yml ' +
            '-f /brain/deploy/cloud/docker-compose.local-agent-os.yml up -d --no-deps --force-recreate ingress'
        );

        const chromaDrift = result.drift[1];

        expect(chromaDrift.recreateCommand).toContain('--force-recreate chroma');
    });

    test('file-backed Compose secrets mounted at /run/secrets/* do not cause false-positive drift', () => {
        const secretFile = path.join(workRoot, 'fleet-plane-token');

        fsExtra.writeFileSync(secretFile, 'secret\n');

        const renderedByService = extractRenderedBindMounts({
            secrets : {'fleet-plane-token': {file: secretFile}},
            services: {
                'fleet-server': {
                    secrets: ['fleet-plane-token'],
                    volumes: []
                }
            }
        });

        const result = evaluateBindMountDrift({
            observedContainers: [
                {
                    containerName: 'neo-local-agent-os-fleet-server-1',
                    service      : 'fleet-server',
                    mounts       : [{Type: 'bind', Source: secretFile, Destination: '/run/secrets/fleet-plane-token', RW: false}]
                }
            ],
            renderedByService,
            recreatedServices: ['mc-server', 'orchestrator', 'kb-server']
        });

        expect(result.clean).toBe(true);
        expect(result.drift).toEqual([]);
    });

    test('observeProjectContainerBindMounts inspects all project containers read-only with zero mutations', async () => {
        const calls            = [],
              existingDir      = path.join(workRoot, 'ingress-local'),
              missingHostFile  = path.join(workRoot, 'Caddyfile.local-agent-os');

        fsExtra.ensureDirSync(existingDir);

        const observed = await observeProjectContainerBindMounts({
            composeProject: 'neo-local-agent-os',
            execFileFn(command, args) {
                calls.push({command, args});

                if (args[0] === 'ps') {
                    return Promise.resolve({stdout: 'neo-local-agent-os-ingress-1\nneo-local-agent-os-chroma-1\n'})
                }

                return Promise.resolve({
                    stdout: JSON.stringify([
                        {
                            Name  : '/neo-local-agent-os-ingress-1',
                            Config: {
                                Labels: {
                                    'com.docker.compose.project'             : 'neo-local-agent-os',
                                    'com.docker.compose.service'             : 'ingress',
                                    'com.docker.compose.project.config_files': '/brain/deploy/cloud/docker-compose.yml,/brain/deploy/cloud/docker-compose.local-agent-os.yml'
                                }
                            },
                            Mounts: [
                                {Type: 'bind', Source: missingHostFile, Destination: '/etc/caddy/Caddyfile', RW: false}
                            ]
                        },
                        {
                            Name  : '/neo-local-agent-os-chroma-1',
                            Config: {
                                Labels: {
                                    'com.docker.compose.project': 'neo-local-agent-os',
                                    'com.docker.compose.service': 'chroma'
                                }
                            },
                            Mounts: [
                                {Type: 'bind', Source: existingDir, Destination: '/extra', RW: false}
                            ]
                        }
                    ])
                })
            }
        });

        expect(observed.state).toBe(BIND_MOUNT_PROBE_STATE.MISSING_HOST_PATHS);
        expect(observed.checkedContainers).toBe(2);
        expect(observed.checkedBindMounts).toBe(2);
        expect(observed.missing).toHaveLength(1);
        expect(observed.missing[0]).toMatchObject({
            containerName: 'neo-local-agent-os-ingress-1',
            service      : 'ingress',
            source       : missingHostFile,
            destination  : '/etc/caddy/Caddyfile'
        });

        expect(calls).toHaveLength(2);
        expect(calls[0].args.slice(0, 2)).toEqual(['ps', '-a']);
        expect(calls[1].args[0]).toBe('inspect');

        const invokedTokens = calls.flatMap(call => call.args);

        for (const forbidden of FORBIDDEN_DOCKER_VERBS) {
            expect(invokedTokens).not.toContain(forbidden)
        }
    });

    test('renderComposeBindMounts invokes docker compose config --format json read-only with zero mutations', async () => {
        const calls  = [],
              result = await renderComposeBindMounts({
                  composeFiles: ['/brain/deploy/cloud/docker-compose.yml', '/brain/deploy/cloud/docker-compose.local-agent-os.yml'],
                  project     : 'neo-local-agent-os',
                  execFileFn(command, args) {
                      calls.push({command, args});

                      return Promise.resolve({
                          stdout: JSON.stringify({
                              services: {
                                  ingress: {
                                      volumes: [{type: 'bind', source: '/brain/deploy/cloud/ingress-local', target: '/etc/caddy', read_only: true}]
                                  }
                              }
                          })
                      })
                  }
              });

        expect(result.error).toBeNull();
        expect(result.renderedByService).toEqual({
            ingress: [{source: '/brain/deploy/cloud/ingress-local', destination: '/etc/caddy', readOnly: true}]
        });
        expect(calls).toHaveLength(1);
        expect(calls[0].command).toBe('docker');
        expect(calls[0].args).toEqual([
            'compose', '-p', 'neo-local-agent-os',
            '-f', '/brain/deploy/cloud/docker-compose.yml',
            '-f', '/brain/deploy/cloud/docker-compose.local-agent-os.yml',
            '--profile', '*', 'config', '--format', 'json'
        ]);

        for (const forbidden of FORBIDDEN_DOCKER_VERBS) {
            expect(calls[0].args).not.toContain(forbidden)
        }
    })
});
