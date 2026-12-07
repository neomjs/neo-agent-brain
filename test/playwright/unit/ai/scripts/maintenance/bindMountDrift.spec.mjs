import fs             from 'node:fs';
import path           from 'node:path';
import {fileURLToPath} from 'node:url';
import {test, expect} from '@playwright/test';

import {
    BIND_MOUNT_CHECK_STATE,
    evaluateBindMountSources,
    evaluateComposeBindMountDrift,
    extractLiveBindMounts,
    extractRenderedComposeBindMounts,
    formatRecreateRemediation,
    normalizeBindMountPath,
    observeProjectBindMounts,
    renderComposeBindMounts
} from '../../../../../../ai/scripts/maintenance/bindMountDrift.mjs';

const repoRoot          = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');
const FORBIDDEN_VERBS   = ['up', 'down', 'rm', 'remove', 'restart', 'stop', 'start', 'exec', 'create', 'run'];

test.describe('bindMountDrift — pure module invariants (#2104)', () => {
    test('stays pure and Neo/AiConfig-free per ADR-0019', async () => {
        const source = await fs.promises.readFile(
            path.join(repoRoot, 'ai/scripts/maintenance/bindMountDrift.mjs'),
            'utf8'
        );
        const code = source.split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');

        expect(code).not.toMatch(/\bAiConfig\b/);
        expect(code).not.toMatch(/process\.env/);
        expect(code).not.toMatch(/from\s+['"]neo\.mjs/);
    });
});

test.describe('bindMountDrift — normalization and extraction (#2104)', () => {
    test('normalizeBindMountPath trims, resolves symlinks, and falls back on ENOENT', () => {
        expect(normalizeBindMountPath('')).toBeNull();
        expect(normalizeBindMountPath('   ')).toBeNull();
        expect(normalizeBindMountPath(null)).toBeNull();

        const symlinked = normalizeBindMountPath('  /var/folders/demo  ', {
            realpathSync(resolved) {
                expect(resolved).toBe(path.resolve('/var/folders/demo'));
                return '/private/var/folders/demo'
            }
        });

        expect(symlinked).toBe('/private/var/folders/demo');

        const missing = normalizeBindMountPath('/tmp/does-not-exist-bind-mount-test', {
            realpathSync() {
                const error = new Error('ENOENT');
                error.code = 'ENOENT';
                throw error
            }
        });

        expect(missing).toBe(path.resolve('/tmp/does-not-exist-bind-mount-test'));
    });

    test('extractLiveBindMounts keeps only Type=bind mounts and sorts deterministically', () => {
        const mounts = [
            {Type: 'volume', Source: '/var/lib/docker/volumes/chroma/_data', Destination: '/data', RW: true},
            {Type: 'tmpfs', Source: '', Destination: '/tmp', RW: true},
            null,
            'not-an-object',
            {Type: 'bind', Source: '/host/z', Destination: '/z', RW: true, Mode: 'rw'},
            {Type: 'bind', Source: '/host/caddy', Destination: '/etc/caddy', RW: false, Mode: 'ro'}
        ];

        expect(extractLiveBindMounts(mounts)).toEqual([
            {source: '/host/caddy', target: '/etc/caddy', readOnly: true},
            {source: '/host/z', target: '/z', readOnly: false}
        ]);
    });

    test('extractRenderedComposeBindMounts parses long-form, short-form, and ignores named volumes', () => {
        const rendered = {
            services: {
                chroma : {volumes: ['chroma-data:/data']},
                ingress: {
                    volumes: [
                        {type: 'bind', source: './ingress-local', target: '/etc/caddy', read_only: true},
                        'shared-sqlite-data:/ignored-named-volume',
                        './kb-config.yaml:/app/kb-config.yaml:ro',
                        '${NEO_HOST_EDGE_STATE_DIR:-${HOME}/state}:/app/host-edge:ro',
                        '~/custom/certs:/etc/certs'
                    ]
                }
            }
        };

        const extracted = extractRenderedComposeBindMounts(rendered, {workingDir: '/opt/neo/deploy/cloud'});

        expect(extracted.chroma).toEqual([]);
        expect(extracted.ingress).toEqual([
            {
                source      : '${NEO_HOST_EDGE_STATE_DIR:-${HOME}/state}',
                target      : '/app/host-edge',
                readOnly    : true,
                interpolated: false
            },
            {
                source      : '/opt/neo/deploy/cloud/kb-config.yaml',
                target      : '/app/kb-config.yaml',
                readOnly    : true,
                interpolated: true
            },
            {
                source      : '/opt/neo/deploy/cloud/ingress-local',
                target      : '/etc/caddy',
                readOnly    : true,
                interpolated: true
            },
            {
                source      : '~/custom/certs',
                target      : '/etc/certs',
                readOnly    : false,
                interpolated: true
            }
        ]);
    });

    test('formatRecreateRemediation shell-quotes paths with whitespace and includes compose identity', () => {
        const cmd = formatRecreateRemediation({
            project        : 'neo-local-agent-os',
            environmentFile: '/opt/my plane/local.env',
            configFiles    : ['/opt/my plane/docker-compose.yml', '/opt/my plane/docker-compose.local-agent-os.yml'],
            service        : 'ingress'
        });

        expect(cmd).toBe(
            "docker compose -p neo-local-agent-os --env-file '/opt/my plane/local.env' " +
            "-f '/opt/my plane/docker-compose.yml' -f '/opt/my plane/docker-compose.local-agent-os.yml' " +
            'up -d --no-deps --force-recreate ingress'
        );
    });
});

test.describe('bindMountDrift — AC-1, AC-2, AC-3, AC-4 evaluation (#2104)', () => {
    const composeIdentity = {
        project    : 'neo-local-agent-os',
        configFiles: ['/repo/deploy/cloud/docker-compose.yml', '/repo/deploy/cloud/docker-compose.local-agent-os.yml'],
        workingDir : '/repo/deploy/cloud'
    };

    test('clean directory bind + volume/tmpfs mounts yields 0 missing and 0 drift', () => {
        const observedContainers = [
            {
                service      : 'chroma',
                containerName: 'neo-local-agent-os-chroma-1',
                mounts       : [
                    {Type: 'volume', Source: '/var/lib/docker/volumes/chroma-data/_data', Destination: '/data', RW: true},
                    {Type: 'tmpfs', Source: '', Destination: '/tmp', RW: true}
                ]
            },
            {
                service      : 'ingress',
                containerName: 'neo-local-agent-os-ingress-1',
                mounts       : [
                    {Type: 'bind', Source: '/repo/deploy/cloud/ingress-local', Destination: '/etc/caddy', RW: false, Mode: 'ro'}
                ]
            }
        ];

        const sourcesResult = evaluateBindMountSources(observedContainers, {
            composeIdentity,
            pathExistsFn: hostPath => hostPath === '/repo/deploy/cloud/ingress-local'
        });

        expect(sourcesResult).toEqual({
            containerCount  : 2,
            checkedBindCount: 1,
            missingHostPaths: []
        });

        const renderedByService = extractRenderedComposeBindMounts({
            services: {
                chroma : {volumes: ['chroma-data:/data']},
                ingress: {volumes: [{type: 'bind', source: './ingress-local', target: '/etc/caddy', read_only: true}]}
            }
        }, {workingDir: composeIdentity.workingDir});

        const driftResult = evaluateComposeBindMountDrift({
            observedContainers,
            renderedBindMountsByService: renderedByService,
            recreatedServices          : ['mc-server'],
            composeIdentity
        });

        expect(driftResult).toEqual({
            driftedServices      : [],
            uninterpolatedSources: [],
            unmatchedServices    : []
        });
    });

    test('missing host bind path (e.g. Caddyfile.local-agent-os absent for ingress) is flagged with exact details and remediation', () => {
        const missingPath        = '/repo/deploy/cloud/Caddyfile.local-agent-os';
        const observedContainers = [
            {
                service      : 'ingress',
                containerName: 'neo-local-agent-os-ingress-1',
                mounts       : [
                    {Type: 'bind', Source: missingPath, Destination: '/etc/caddy/Caddyfile', RW: false, Mode: 'ro'}
                ]
            }
        ];

        const result = evaluateBindMountSources(observedContainers, {
            composeIdentity,
            pathExistsFn: () => false
        });

        expect(result.containerCount).toBe(1);
        expect(result.checkedBindCount).toBe(1);
        expect(result.missingHostPaths).toEqual([
            {
                service      : 'ingress',
                containerName: 'neo-local-agent-os-ingress-1',
                source       : missingPath,
                target       : '/etc/caddy/Caddyfile',
                readOnly     : true,
                remediation  :
                    'docker compose -p neo-local-agent-os -f /repo/deploy/cloud/docker-compose.yml ' +
                    '-f /repo/deploy/cloud/docker-compose.local-agent-os.yml up -d --no-deps --force-recreate ingress'
            }
        ]);
    });

    test('detects file-vs-directory bind drift, source drift, readOnly drift, and recreated vs non-recreated status', () => {
        const observedContainers = [
            {
                service      : 'ingress',
                containerName: 'neo-local-agent-os-ingress-1',
                mounts       : [
                    {Type: 'bind', Source: '/repo/deploy/cloud/Caddyfile.local-agent-os', Destination: '/etc/caddy/Caddyfile', RW: false, Mode: 'ro'}
                ]
            },
            {
                service      : 'kb-server',
                containerName: 'neo-local-agent-os-kb-server-1',
                mounts       : [
                    {Type: 'bind', Source: '/old/path/kb-config.yaml', Destination: '/app/kb-config.yaml', RW: true, Mode: 'rw'}
                ]
            }
        ];

        const renderedByService = {
            ingress    : [{source: '/repo/deploy/cloud/ingress-local', target: '/etc/caddy', readOnly: true, interpolated: true}],
            'kb-server': [{source: '/repo/deploy/cloud/kb-config.yaml', target: '/app/kb-config.yaml', readOnly: true, interpolated: true}]
        };

        const driftResult = evaluateComposeBindMountDrift({
            observedContainers,
            renderedBindMountsByService: renderedByService,
            recreatedServices          : ['kb-server'],
            composeIdentity
        });

        expect(driftResult.driftedServices).toHaveLength(2);

        const ingressDrift = driftResult.driftedServices.find(entry => entry.service === 'ingress');
        expect(ingressDrift.nonRecreated).toBe(true);
        expect(ingressDrift.containerName).toBe('neo-local-agent-os-ingress-1');
        expect(ingressDrift.differences).toEqual([
            {
                kind           : 'missing-in-live',
                target         : '/etc/caddy',
                desiredSource  : '/repo/deploy/cloud/ingress-local',
                desiredReadOnly: true
            },
            {
                kind        : 'extra-in-live',
                target      : '/etc/caddy/Caddyfile',
                liveSource  : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                liveReadOnly: true
            }
        ]);
        expect(ingressDrift.remediation).toContain('up -d --no-deps --force-recreate ingress');

        const kbDrift = driftResult.driftedServices.find(entry => entry.service === 'kb-server');
        expect(kbDrift.nonRecreated).toBe(false);
        expect(kbDrift.differences).toEqual([
            {
                kind         : 'source-mismatch',
                target       : '/app/kb-config.yaml',
                liveSource   : '/old/path/kb-config.yaml',
                desiredSource: '/repo/deploy/cloud/kb-config.yaml'
            },
            {
                kind           : 'read-only-mismatch',
                target         : '/app/kb-config.yaml',
                liveReadOnly   : false,
                desiredReadOnly: true
            }
        ]);
    });

    test('uninterpolated ${VAR} sources skip false source-mismatch while still checking target and readOnly', () => {
        const observedContainers = [
            {
                service      : 'mc-server',
                containerName: 'neo-local-agent-os-mc-server-1',
                mounts       : [
                    {Type: 'bind', Source: '/Users/op/Library/records', Destination: '/app/wake-receiver-records', RW: true, Mode: 'rw'}
                ]
            }
        ];

        const renderedByService = {
            'mc-server': [
                {
                    source      : '${NEO_WAKE_RECEIVER_RECORDS_HOST_DIR}',
                    target      : '/app/wake-receiver-records',
                    readOnly    : true,
                    interpolated: false
                }
            ]
        };

        const driftResult = evaluateComposeBindMountDrift({
            observedContainers,
            renderedBindMountsByService: renderedByService,
            recreatedServices          : [],
            composeIdentity
        });

        expect(driftResult.uninterpolatedSources).toEqual([
            {
                service      : 'mc-server',
                target       : '/app/wake-receiver-records',
                desiredSource: '${NEO_WAKE_RECEIVER_RECORDS_HOST_DIR}'
            }
        ]);
        expect(driftResult.driftedServices).toHaveLength(1);
        expect(driftResult.driftedServices[0].differences).toEqual([
            {
                kind           : 'read-only-mismatch',
                target         : '/app/wake-receiver-records',
                liveReadOnly   : false,
                desiredReadOnly: true
            }
        ]);
    });
});

test.describe('bindMountDrift — read-only Docker observers (#2104)', () => {
    test('observeProjectBindMounts uses only read-only ps/inspect and detects missing host path across all containers', async () => {
        const calls = [];

        const result = await observeProjectBindMounts({
            composeProject: 'neo-local-agent-os',
            pathExistsFn  : hostPath => hostPath !== '/repo/deploy/cloud/Caddyfile.local-agent-os',
            execFileFn    : async (command, args) => {
                calls.push({command, args});

                if (args[0] === 'ps') {
                    return {
                        stdout: [
                            'neo-local-agent-os-chroma-1\tchroma',
                            'neo-local-agent-os-ingress-1\tingress'
                        ].join('\n')
                    }
                }

                if (args[0] === 'inspect' && args[1] === 'neo-local-agent-os-chroma-1') {
                    return {
                        stdout: JSON.stringify({
                            Mounts: [{Type: 'volume', Source: '/vol/chroma', Destination: '/data', RW: true}],
                            Labels: {
                                'com.docker.compose.project'             : 'neo-local-agent-os',
                                'com.docker.compose.service'             : 'chroma',
                                'com.docker.compose.project.config_files': '/repo/deploy/cloud/docker-compose.yml'
                            }
                        })
                    }
                }

                if (args[0] === 'inspect' && args[1] === 'neo-local-agent-os-ingress-1') {
                    return {
                        stdout: JSON.stringify({
                            Mounts: [
                                {
                                    Type       : 'bind',
                                    Source     : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                                    Destination: '/etc/caddy/Caddyfile',
                                    RW         : false,
                                    Mode       : 'ro'
                                }
                            ],
                            Labels: {
                                'com.docker.compose.project'             : 'neo-local-agent-os',
                                'com.docker.compose.service'             : 'ingress',
                                'com.docker.compose.project.config_files': '/repo/deploy/cloud/docker-compose.yml,/repo/deploy/cloud/docker-compose.local-agent-os.yml'
                            }
                        })
                    }
                }

                throw new Error(`unexpected docker command: ${args.join(' ')}`)
            }
        });

        expect(result.state).toBe(BIND_MOUNT_CHECK_STATE.MISSING_HOST_PATHS);
        expect(result.containerCount).toBe(2);
        expect(result.checkedBindCount).toBe(1);
        expect(result.missingHostPaths).toHaveLength(1);
        expect(result.missingHostPaths[0].service).toBe('ingress');
        expect(result.missingHostPaths[0].source).toBe('/repo/deploy/cloud/Caddyfile.local-agent-os');

        expect(calls).toHaveLength(3);

        for (const call of calls) {
            expect(call.command).toBe('docker');
            expect(['ps', 'inspect']).toContain(call.args[0]);

            for (const forbidden of FORBIDDEN_VERBS) {
                expect(call.args).not.toContain(forbidden)
            }
        }
    });

    test('observeProjectBindMounts handles skipped, empty project, and Docker failure cleanly', async () => {
        const skipped = await observeProjectBindMounts({composeProject: '  '});
        expect(skipped.state).toBe(BIND_MOUNT_CHECK_STATE.SKIPPED);

        const empty = await observeProjectBindMounts({
            composeProject: 'neo-empty',
            execFileFn    : async () => ({stdout: ''})
        });
        expect(empty.state).toBe(BIND_MOUNT_CHECK_STATE.CLEAN);
        expect(empty.containerCount).toBe(0);

        const failed = await observeProjectBindMounts({
            composeProject: 'neo-fail',
            execFileFn    : async () => { throw new Error('daemon down') }
        });
        expect(failed.state).toBe(BIND_MOUNT_CHECK_STATE.UNAVAILABLE);
        expect(failed.reason).toContain('daemon down');
    });

    test('renderComposeBindMounts uses read-only compose config and falls back to --no-interpolate', async () => {
        const calls = [];

        const result = await renderComposeBindMounts({
            composeIdentity: {
                project        : 'neo-local-agent-os',
                configFiles    : ['/repo/deploy/cloud/docker-compose.yml', '/repo/deploy/cloud/docker-compose.local-agent-os.yml'],
                workingDir     : '/repo/deploy/cloud',
                environmentFile: '/repo/deploy/cloud/.env'
            },
            pathExistsFn: filePath => filePath === '/repo/deploy/cloud/.env',
            execFileFn  : async (command, args) => {
                calls.push({command, args});

                if (!args.includes('--no-interpolate')) {
                    throw new Error('required variable NEO_WAKE_RECEIVER_RECORDS_HOST_DIR is missing')
                }

                return {
                    stdout: JSON.stringify({
                        services: {
                            ingress: {
                                volumes: [
                                    {type: 'bind', source: './ingress-local', target: '/etc/caddy', read_only: true}
                                ]
                            },
                            'mc-server': {
                                volumes: [
                                    {type: 'bind', source: '${NEO_WAKE_RECEIVER_RECORDS_HOST_DIR}', target: '/app/wake-receiver-records', read_only: true}
                                ]
                            }
                        }
                    })
                }
            }
        });

        expect(result.ok).toBe(true);
        expect(result.interpolated).toBe(false);
        expect(result.bindMountsByService.ingress[0]).toEqual({
            source      : '/repo/deploy/cloud/ingress-local',
            target      : '/etc/caddy',
            readOnly    : true,
            interpolated: true
        });
        expect(result.bindMountsByService['mc-server'][0]).toEqual({
            source      : '${NEO_WAKE_RECEIVER_RECORDS_HOST_DIR}',
            target      : '/app/wake-receiver-records',
            readOnly    : true,
            interpolated: false
        });

        expect(calls).toHaveLength(2);

        for (const call of calls) {
            expect(call.command).toBe('docker');
            expect(call.args[0]).toBe('compose');
            expect(call.args[1]).toBe('--profile');
            expect(call.args[2]).toBe('*');
            expect(call.args).toContain('config');
            expect(call.args).toContain('--env-file');

            for (const forbidden of FORBIDDEN_VERBS) {
                expect(call.args).not.toContain(forbidden)
            }
        }
    });

    test('extractRenderedComposeBindMounts includes file-backed Compose secrets and avoids false extra-in-live drift', () => {
        const rendered = extractRenderedComposeBindMounts({
            secrets: {
                'mcp-auth-token': {file: '/Users/op/.neo-ai/secrets/mcp-auth-token'},
                'gemini-api-key': {file: '/dev/null'}
            },
            services: {
                'mc-server': {
                    volumes: [
                        {type: 'bind', source: '/Users/op/host-edge', target: '/app/host-edge', read_only: true}
                    ],
                    secrets: [
                        {source: 'mcp-auth-token', target: '/run/secrets/mcp-auth-token'},
                        'gemini-api-key'
                    ]
                }
            }
        });

        expect(rendered['mc-server']).toEqual([
            {source: '/Users/op/host-edge', target: '/app/host-edge', readOnly: true, interpolated: true},
            {source: '/dev/null', target: '/run/secrets/gemini-api-key', readOnly: true, interpolated: true},
            {source: '/Users/op/.neo-ai/secrets/mcp-auth-token', target: '/run/secrets/mcp-auth-token', readOnly: true, interpolated: true}
        ]);

        const cleanDrift = evaluateComposeBindMountDrift({
            observedContainers: [{
                service      : 'mc-server',
                containerName: 'neo-local-agent-os-mc-server-1',
                mounts       : [
                    {Type: 'bind', Source: '/Users/op/host-edge', Destination: '/app/host-edge', RW: false, Mode: 'ro'},
                    {Type: 'bind', Source: '/dev/null', Destination: '/run/secrets/gemini-api-key', RW: false, Mode: ''},
                    {Type: 'bind', Source: '/Users/op/.neo-ai/secrets/mcp-auth-token', Destination: '/run/secrets/mcp-auth-token', RW: false, Mode: ''}
                ]
            }],
            renderedBindMountsByService: rendered,
            recreatedServices          : ['mc-server'],
            realpathSync               : p => p
        });

        expect(cleanDrift.driftedServices).toEqual([]);
    });

    test('evaluateBindMountSources skips VM-resolved /var/run/docker.sock on non-Linux hosts but checks it on Linux', () => {
        const containers = [{
            service      : 'orchestrator',
            containerName: 'neo-local-agent-os-orchestrator-1',
            mounts       : [
                {Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', RW: true, Mode: ''}
            ]
        }];

        const macResult = evaluateBindMountSources(containers, {
            platform    : 'darwin',
            pathExistsFn: () => false
        });
        expect(macResult.checkedBindCount).toBe(1);
        expect(macResult.missingHostPaths).toEqual([]);

        const linuxResult = evaluateBindMountSources(containers, {
            platform    : 'linux',
            pathExistsFn: () => false
        });
        expect(linuxResult.checkedBindCount).toBe(1);
        expect(linuxResult.missingHostPaths).toHaveLength(1);
        expect(linuxResult.missingHostPaths[0].source).toBe('/var/run/docker.sock');
    });
});
