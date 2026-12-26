import {test, expect}  from '@playwright/test';
import fs              from 'fs-extra';
import os              from 'node:os';
import path            from 'path';
import {execFile}      from 'node:child_process';
import {promisify}     from 'node:util';
import {fileURLToPath} from 'url';

import {
    buildMigrationPlan,
    buildRecreateServiceCommand,
    evaluateBindMountDrift,
    extractBindMounts,
    extractRenderedComposeBindMounts,
    formatBindMountFindings,
    formatPlan,
    parseObservedEnv
} from '../../../../../../ai/scripts/maintenance/deploymentMigrationCore.mjs';
import {
    observeProjectBindMounts,
    renderComposeConfig
} from '../../../../../../ai/scripts/maintenance/migrateDeployment.mjs';
import {
    REDEPLOY_PREFLIGHT_DECISION,
    runRedeployPreflight
} from '../../../../../../ai/scripts/maintenance/redeployPreflight.mjs';

const execFileAsync    = promisify(execFile),
      repoRoot         = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
      DRIVER_REL       = 'ai/scripts/maintenance/migrateDeployment.mjs',
      TARGET_SHA       = '8a5808007ac4647041d2b425ceba76426a707a50',
      OLD_SHA          = 'efe4490dd7fef0beb9df9ae21363b8e44e05ad3d',
      COMPOSE_DIR      = '/repo/deploy/cloud',
      COMPOSE_FILES    = ['/repo/deploy/cloud/docker-compose.yml', '/repo/deploy/cloud/docker-compose.local-agent-os.yml'],
      PROJECT_ID       = 'neo-local-agent-os',
      COMPOSE_IDENTITY = {
          configFiles: COMPOSE_FILES,
          project    : PROJECT_ID,
          workingDir : COMPOSE_DIR
      },
      FORBIDDEN_DOCKER_VERBS = ['up', 'down', 'rm', 'remove', 'stop', 'start', 'restart', 'kill', 'create', 'run', 'exec'],
      silent                 = {error: () => {}, log: () => {}, warn: () => {}};

/**
 * @summary Asserts that every recorded command is strictly read-only Docker metadata/config inspection.
 * @param {Array<{command: String, args: String[]}>} calls
 */
function assertReadOnlyDockerCalls(calls) {
    expect(calls.length).toBeGreaterThan(0);

    for (const {command, args} of calls) {
        expect(command).toBe('docker');

        const isPs            = args[0] === 'ps',
              isInspect       = args[0] === 'inspect',
              isComposeConfig = args[0] === 'compose' && args.includes('config') && args.includes('--format');

        expect(isPs || isInspect || isComposeConfig, `non-read-only docker call: ${args.join(' ')}`).toBe(true);

        for (const forbidden of FORBIDDEN_DOCKER_VERBS) {
            expect(args, `forbidden verb '${forbidden}' in: ${args.join(' ')}`).not.toContain(forbidden)
        }
    }
}

test.describe('evaluateBindMountDrift — pure bind-mount and Compose-drift evaluator', () => {
    test('healthy directory bind (./ingress-local:/etc/caddy) with named volumes and Compose secrets evaluates clean', () => {
        const renderedCompose = {
                  secrets : {
                      'mcp-auth-token': {file: '/Users/operator/.neo-ai/secrets/mcp-auth-token'}
                  },
                  services: {
                      chroma : {
                          volumes: [{source: 'chroma-data', target: '/data', type: 'volume'}]
                      },
                      ingress: {
                          profiles: ['ingress'],
                          volumes : [{
                              read_only: true,
                              source   : './ingress-local/',
                              target   : '/etc/caddy/',
                              type     : 'bind'
                          }]
                      },
                      'kb-server': {
                          secrets: [{source: 'mcp-auth-token', target: '/run/secrets/mcp-auth-token'}],
                          volumes: [{
                              read_only: true,
                              source   : '/repo/deploy/cloud/kb-config.yaml',
                              target   : '/app/kb-config.yaml',
                              type     : 'bind'
                          }]
                      }
                  }
              },
              existingPaths = new Set([
                  '/repo/deploy/cloud/ingress-local',
                  '/repo/deploy/cloud/kb-config.yaml',
                  '/Users/operator/.neo-ai/secrets/mcp-auth-token'
              ]),
              containers = [
                  {
                      mounts : [{Destination: '/data', Name: 'neo-local-agent-os_chroma-data', Type: 'volume'}],
                      name   : 'neo-local-agent-os-chroma-1',
                      service: 'chroma'
                  },
                  {
                      mounts : [{
                          Destination: '/etc/caddy',
                          Mode       : 'ro',
                          RW         : false,
                          Source     : '/repo/deploy/cloud/ingress-local',
                          Type       : 'bind'
                      }],
                      name   : 'neo-local-agent-os-ingress-1',
                      service: 'ingress'
                  },
                  {
                      mounts : [
                          {
                              Destination: '/app/kb-config.yaml',
                              Mode       : 'ro',
                              RW         : false,
                              Source     : '/repo/deploy/cloud/kb-config.yaml',
                              Type       : 'bind'
                          },
                          {
                              Destination: '/run/secrets/mcp-auth-token',
                              Mode       : 'ro',
                              RW         : false,
                              Source     : '/Users/operator/.neo-ai/secrets/mcp-auth-token',
                              Type       : 'bind'
                          }
                      ],
                      name   : 'neo-local-agent-os-kb-server-1',
                      service: 'kb-server'
                  }
              ],
              report = evaluateBindMountDrift({
                  composeIdentity: COMPOSE_IDENTITY,
                  containers,
                  existsSync     : hostPath => existingPaths.has(hostPath),
                  renderedCompose,
                  workingDir     : COMPOSE_DIR
              });

        expect(report.clean).toBe(true);
        expect(report.inspectedContainerCount).toBe(3);
        expect(report.bindMountCount).toBe(3);
        expect(report.composeDriftEvaluated).toBe(true);
        expect(report.missingHostPaths).toEqual([]);
        expect(report.mountDrift).toEqual([]);
        expect(report.remediationCommands).toEqual([]);
        expect(report.unchecked).toEqual([])
    });

    test('running container with deleted host bind path (Caddyfile.local-agent-os) is flagged with exact container, service, source, and target', () => {
        const deletedSource = '/repo/deploy/cloud/Caddyfile.local-agent-os',
              report        = evaluateBindMountDrift({
                  composeIdentity: COMPOSE_IDENTITY,
                  containers     : [{
                      mounts : [{
                          Destination: '/etc/caddy/Caddyfile',
                          Mode       : 'ro',
                          RW         : false,
                          Source     : deletedSource,
                          Type       : 'bind'
                      }],
                      name   : 'neo-local-agent-os-ingress-1',
                      service: 'ingress',
                      state  : 'running'
                  }],
                  existsSync     : () => false
              });

        expect(report.clean).toBe(false);
        expect(report.composeDriftEvaluated).toBe(false);
        expect(report.missingHostPaths).toHaveLength(1);
        expect(report.missingHostPaths[0]).toMatchObject({
            container: 'neo-local-agent-os-ingress-1',
            kind     : 'missing-bind-mount-source',
            service  : 'ingress',
            source   : deletedSource,
            target   : '/etc/caddy/Caddyfile'
        });
        expect(report.missingHostPaths[0].remediationCommand).toBe(
            `docker compose -p ${PROJECT_ID} -f ${COMPOSE_FILES[0]} -f ${COMPOSE_FILES[1]} up -d --no-deps --force-recreate ingress`
        );
        expect(report.remediationCommands).toEqual([report.missingHostPaths[0].remediationCommand])
    });

    test('diverging live bind mount on non-recreated ingress and chroma services surfaces exact drift and targeted --force-recreate command', () => {
        const renderedCompose = {
                  services: {
                      chroma     : {
                          volumes: [
                              {source: 'chroma-data', target: '/data', type: 'volume'},
                              {read_only: true, source: '/repo/deploy/cloud/chroma-config.yaml', target: '/config.yaml', type: 'bind'}
                          ]
                      },
                      ingress    : {
                          profiles: ['ingress'],
                          volumes : [{
                              read_only: true,
                              source   : '/repo/deploy/cloud/ingress-local',
                              target   : '/etc/caddy',
                              type     : 'bind'
                          }]
                      },
                      'mc-server': {
                          volumes: [{
                              read_only: true,
                              source   : '/repo/deploy/cloud/new-mc-dir',
                              target   : '/app/mc-dir',
                              type     : 'bind'
                          }]
                      }
                  }
              },
              existingPaths = new Set([
                  '/repo/deploy/cloud/Caddyfile.local-agent-os',
                  '/repo/deploy/cloud/chroma-old-config.yaml',
                  '/repo/deploy/cloud/old-mc-dir'
              ]),
              containers = [
                  {
                      mounts : [
                          {Destination: '/data', Name: 'neo-local-agent-os_chroma-data', Type: 'volume'},
                          {
                              Destination: '/config.yaml',
                              Mode       : 'ro',
                              RW         : false,
                              Source     : '/repo/deploy/cloud/chroma-old-config.yaml',
                              Type       : 'bind'
                          }
                      ],
                      name   : 'neo-local-agent-os-chroma-1',
                      service: 'chroma'
                  },
                  {
                      mounts : [{
                          Destination: '/etc/caddy/Caddyfile',
                          Mode       : 'ro',
                          RW         : false,
                          Source     : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                          Type       : 'bind'
                      }],
                      name   : 'neo-local-agent-os-ingress-1',
                      service: 'ingress'
                  },
                  {
                      mounts : [{
                          Destination: '/app/mc-dir',
                          Mode       : 'ro',
                          RW         : false,
                          Source     : '/repo/deploy/cloud/old-mc-dir',
                          Type       : 'bind'
                      }],
                      name   : 'neo-local-agent-os-mc-server-1',
                      service: 'mc-server'
                  }
              ],
              report = evaluateBindMountDrift({
                  composeIdentity  : COMPOSE_IDENTITY,
                  containers,
                  existsSync       : hostPath => existingPaths.has(hostPath),
                  recreatedServices: ['mc-server'],
                  renderedCompose
              });

        expect(report.clean).toBe(false);
        expect(report.missingHostPaths).toEqual([]);

        // Recreated `mc-server` is excluded from Compose-drift blockers; non-recreated `chroma` and `ingress` are flagged.
        expect(report.mountDrift.some(entry => entry.service === 'mc-server')).toBe(false);

        const chromaDrift  = report.mountDrift.find(entry => entry.service === 'chroma'),
              ingressDrift = report.mountDrift.filter(entry => entry.service === 'ingress');

        expect(chromaDrift).toMatchObject({
            container     : 'neo-local-agent-os-chroma-1',
            driftKind     : 'source-mismatch',
            expectedSource: '/repo/deploy/cloud/chroma-config.yaml',
            expectedTarget: '/config.yaml',
            liveSource    : '/repo/deploy/cloud/chroma-old-config.yaml',
            liveTarget    : '/config.yaml',
            service       : 'chroma'
        });
        expect(chromaDrift.remediationCommand).toBe(
            `docker compose -p ${PROJECT_ID} -f ${COMPOSE_FILES[0]} -f ${COMPOSE_FILES[1]} up -d --no-deps --force-recreate chroma`
        );

        expect(ingressDrift.map(entry => entry.driftKind).sort()).toEqual(['missing-bind', 'unexpected-live-bind']);
        expect(ingressDrift[0].remediationCommand).toBe(
            `docker compose -p ${PROJECT_ID} -f ${COMPOSE_FILES[0]} -f ${COMPOSE_FILES[1]} --profile ingress up -d --no-deps --force-recreate ingress`
        );
        expect(report.remediationCommands).toEqual([
            chromaDrift.remediationCommand,
            ingressDrift[0].remediationCommand
        ])
    });

    test('detects target-mismatch when host source matches but container target diverged', () => {
        const renderedCompose = {
                  services: {
                      ingress: {
                          profiles: ['ingress'],
                          volumes : ['./ingress-local:/etc/caddy:ro']
                      }
                  }
              },
              report = evaluateBindMountDrift({
                  composeIdentity: COMPOSE_IDENTITY,
                  containers     : [{
                      mounts : [{
                          Destination: '/etc/caddy-legacy',
                          Mode       : 'ro',
                          RW         : false,
                          Source     : '/repo/deploy/cloud/ingress-local',
                          Type       : 'bind'
                      }],
                      name   : 'neo-local-agent-os-ingress-1',
                      service: 'ingress'
                  }],
                  existsSync: () => true,
                  renderedCompose,
                  workingDir: COMPOSE_DIR
              });

        expect(report.clean).toBe(false);
        expect(report.mountDrift).toHaveLength(1);
        expect(report.mountDrift[0]).toMatchObject({
            driftKind     : 'target-mismatch',
            expectedTarget: '/etc/caddy',
            liveTarget    : '/etc/caddy-legacy',
            service       : 'ingress'
        })
    });

    test('extractBindMounts filters non-bind types and extractRenderedComposeBindMounts resolves short-form binds only', () => {
        const mounts = extractBindMounts([
            {Destination: '/data', Name: 'chroma-data', Type: 'volume'},
            {Destination: '/tmp', Type: 'tmpfs'},
            {Destination: '/etc/caddy/', RW: false, Source: '/repo/deploy/cloud/ingress-local/', Type: 'bind'}
        ]);

        expect(mounts).toEqual([{
            normalizedSource: '/repo/deploy/cloud/ingress-local',
            normalizedTarget: '/etc/caddy',
            readOnly        : true,
            source          : '/repo/deploy/cloud/ingress-local/',
            target          : '/etc/caddy/'
        }]);

        const expected = extractRenderedComposeBindMounts({
            services: {
                ingress: {
                    volumes: ['caddy-data:/data', './ingress-local:/etc/caddy:ro']
                }
            }
        }, {workingDir: COMPOSE_DIR});

        expect(expected.ingress).toHaveLength(1);
        expect(expected.ingress[0]).toMatchObject({
            normalizedSource: '/repo/deploy/cloud/ingress-local',
            normalizedTarget: '/etc/caddy',
            readOnly        : true
        })
    });

    test('buildRecreateServiceCommand safely quotes paths containing spaces', () => {
        const command = buildRecreateServiceCommand({
            composeIdentity: {
                configFiles: ['/Users/Alice Smith/deploy/docker-compose.yml'],
                project    : 'neo-local-agent-os'
            },
            profiles: ['ingress'],
            service : 'ingress'
        });

        expect(command).toBe(
            "docker compose -p neo-local-agent-os -f '/Users/Alice Smith/deploy/docker-compose.yml' --profile ingress up -d --no-deps --force-recreate ingress"
        )
    });

    test('buildMigrationPlan and formatPlan surface missing bind-mount source and Compose drift as blockers with remediation', () => {
        const bindMountReport = evaluateBindMountDrift({
                  composeIdentity: COMPOSE_IDENTITY,
                  containers     : [{
                      mounts : [{
                          Destination: '/etc/caddy/Caddyfile',
                          Mode       : 'ro',
                          RW         : false,
                          Source     : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                          Type       : 'bind'
                      }],
                      name   : 'neo-local-agent-os-ingress-1',
                      service: 'ingress'
                  }],
                  existsSync     : () => false,
                  renderedCompose: {
                      services: {
                          ingress: {
                              profiles: ['ingress'],
                              volumes : [{
                                  read_only: true,
                                  source   : '/repo/deploy/cloud/ingress-local',
                                  target   : '/etc/caddy',
                                  type     : 'bind'
                              }]
                          }
                      }
                  }
              }),
              plan = buildMigrationPlan({
                  bindMountReport,
                  census              : {
                      forbiddenEnv            : {},
                      optionalOverrides       : [],
                      profile                 : 'deploy/cloud/docker-compose.yml',
                      requiredDeploymentInputs: ['NEO_REQ'],
                      secrets                 : []
                  },
                  composeIdentity     : COMPOSE_IDENTITY,
                  deployedRevisions   : {'mc-server': OLD_SHA},
                  observationByService: {'mc-server': {configRead: true, inspected: true}},
                  observedEnvByService: {'mc-server': parseObservedEnv(['NEO_REQ=ok'])},
                  serviceScopes       : {'mc-server': new Set(['NEO_REQ'])},
                  targetRevision      : TARGET_SHA
              }),
              formatted      = formatPlan(plan),
              preflightLines = formatBindMountFindings(bindMountReport, '[preflight]').join('\n');

        expect(plan.clean).toBe(false);
        expect(plan.blockers.map(blocker => blocker.kind)).toEqual([
            'missing-bind-mount-source',
            'bind-mount-compose-drift',
            'bind-mount-compose-drift'
        ]);
        expect(formatted).toContain('verdict: REFUSED');
        expect(formatted).toContain('missing-bind-mount-source: ingress:/etc/caddy/Caddyfile');
        expect(formatted).toContain('bind-mount-compose-drift: ingress:/etc/caddy');
        expect(formatted).toContain('up -d --no-deps --force-recreate ingress');
        expect(preflightLines).toContain('DRIFT DETECTED');
        expect(preflightLines).toContain('up -d --no-deps --force-recreate ingress')
    });
});

test.describe('observeProjectBindMounts & renderComposeConfig — strictly read-only Docker inspection', () => {
    test('inspects every project container (including ingress and chroma) with read-only ps/inspect/config commands only', async () => {
        const calls = [],
              runFn = async (command, args) => {
                  calls.push({args, command});

                  if (args[0] === 'ps') {
                      return {
                          code  : 0,
                          ok    : true,
                          stderr: '',
                          stdout: [
                              'neo-local-agent-os-chroma-1\tchroma\trunning',
                              'neo-local-agent-os-ingress-1\tingress\trunning',
                              'neo-local-agent-os-mc-server-1\tmc-server\trunning'
                          ].join('\n')
                      }
                  }

                  if (args[0] === 'inspect' && args.includes('{{json .Mounts}}')) {
                      const container = args[1];

                      if (container.includes('ingress')) {
                          return {
                              code  : 0,
                              ok    : true,
                              stderr: '',
                              stdout: JSON.stringify([{
                                  Destination: '/etc/caddy/Caddyfile',
                                  Mode       : 'ro',
                                  RW         : false,
                                  Source     : '/repo/deploy/cloud/Caddyfile.local-agent-os',
                                  Type       : 'bind'
                              }])
                          }
                      }

                      if (container.includes('chroma')) {
                          return {
                              code  : 0,
                              ok    : true,
                              stderr: '',
                              stdout: JSON.stringify([{
                                  Destination: '/data',
                                  Name       : 'neo-local-agent-os_chroma-data',
                                  Type       : 'volume'
                              }])
                          }
                      }

                      return {code: 0, ok: true, stderr: '', stdout: '[]'}
                  }

                  if (args[0] === 'inspect' && args.includes('{{json .Config}}')) {
                      return {
                          code  : 0,
                          ok    : true,
                          stderr: '',
                          stdout: JSON.stringify({
                              Labels: {
                                  'com.docker.compose.project'             : PROJECT_ID,
                                  'com.docker.compose.project.config_files': COMPOSE_FILES.join(','),
                                  'com.docker.compose.project.working_dir' : COMPOSE_DIR
                              }
                          })
                      }
                  }

                  if (args[0] === 'compose' && args.includes('config')) {
                      return {
                          code  : 0,
                          ok    : true,
                          stderr: '',
                          stdout: JSON.stringify({
                              services: {
                                  chroma : {volumes: [{source: 'chroma-data', target: '/data', type: 'volume'}]},
                                  ingress: {
                                      profiles: ['ingress'],
                                      volumes : [{
                                          read_only: true,
                                          source   : '/repo/deploy/cloud/ingress-local',
                                          target   : '/etc/caddy',
                                          type     : 'bind'
                                      }]
                                  },
                                  'mc-server': {volumes: []}
                              }
                          })
                      }
                  }

                  throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
              },
              report = await observeProjectBindMounts({
                  composeProject   : PROJECT_ID,
                  existsSync       : hostPath => hostPath === '/repo/deploy/cloud/ingress-local',
                  recreatedServices: ['mc-server'],
                  runFn
              });

        assertReadOnlyDockerCalls(calls);
        expect(report.state).toBe('observed');
        expect(report.clean).toBe(false);
        expect(report.inspectedContainerCount).toBe(3);
        expect(report.missingHostPaths).toHaveLength(1);
        expect(report.missingHostPaths[0].container).toBe('neo-local-agent-os-ingress-1');
        expect(report.missingHostPaths[0].source).toBe('/repo/deploy/cloud/Caddyfile.local-agent-os');
        expect(report.mountDrift.every(item => item.service === 'ingress')).toBe(true);
        expect(report.remediationCommands).toEqual([
            `docker compose -p ${PROJECT_ID} -f ${COMPOSE_FILES[0]} -f ${COMPOSE_FILES[1]} --profile ingress up -d --no-deps --force-recreate ingress`
        ])
    });

    test('renderComposeConfig passes project, project-directory, ordered -f files, and --profile * to read-only config --format json', async () => {
        const calls  = [],
              result = await renderComposeConfig({
                  composeIdentity: COMPOSE_IDENTITY,
                  runFn          : async (command, args) => {
                      calls.push({args, command});

                      return {
                          code  : 0,
                          ok    : true,
                          stderr: '',
                          stdout: JSON.stringify({services: {ingress: {volumes: []}}})
                      }
                  }
              });

        assertReadOnlyDockerCalls(calls);
        expect(result.error).toBeNull();
        expect(result.renderedCompose).toEqual({services: {ingress: {volumes: []}}});
        expect(calls[0].args).toEqual([
            'compose',
            '-p', PROJECT_ID,
            '--project-directory', COMPOSE_DIR,
            '-f', COMPOSE_FILES[0],
            '-f', COMPOSE_FILES[1],
            '--profile', '*',
            'config', '--format', 'json'
        ])
    });

    test('redeployPreflight proceeds cleanly when bind mounts match rendered Compose and executes only read-only Docker commands', async () => {
        const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-preflight-bind-clean-'));

        try {
            const backupRoot = path.join(workRoot, 'backups'),
                  calls      = [],
                  result     = await runRedeployPreflight({
                      backupRoot,
                      composeProject: PROJECT_ID,
                      dockerRunFn   : async (command, args) => {
                          calls.push({args, command});

                          if (args[0] === 'ps') {
                              return {code: 0, ok: true, stderr: '', stdout: 'neo-local-agent-os-ingress-1\tingress\trunning'}
                          }

                          if (args[0] === 'inspect' && args.includes('{{json .Mounts}}')) {
                              return {
                                  code  : 0,
                                  ok    : true,
                                  stderr: '',
                                  stdout: JSON.stringify([{
                                      Destination: '/etc/caddy',
                                      Mode       : 'ro',
                                      RW         : false,
                                      Source     : '/repo/deploy/cloud/ingress-local',
                                      Type       : 'bind'
                                  }])
                              }
                          }

                          if (args[0] === 'inspect' && args.includes('{{json .Config}}')) {
                              return {
                                  code  : 0,
                                  ok    : true,
                                  stderr: '',
                                  stdout: JSON.stringify({
                                      Labels: {
                                          'com.docker.compose.project'             : PROJECT_ID,
                                          'com.docker.compose.project.config_files': COMPOSE_FILES.join(','),
                                          'com.docker.compose.project.working_dir' : COMPOSE_DIR
                                      }
                                  })
                              }
                          }

                          if (args[0] === 'compose' && args.includes('config')) {
                              return {
                                  code  : 0,
                                  ok    : true,
                                  stderr: '',
                                  stdout: JSON.stringify({
                                      services: {
                                          ingress: {
                                              profiles: ['ingress'],
                                              volumes : [{
                                                  read_only: true,
                                                  source   : '/repo/deploy/cloud/ingress-local',
                                                  target   : '/etc/caddy',
                                                  type     : 'bind'
                                              }]
                                          }
                                      }
                                  })
                              }
                          }

                          throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
                      },
                      existsSyncFn: hostPath => hostPath === '/repo/deploy/cloud/ingress-local',
                      logger      : silent,
                      probeFn     : async () => ({
                          bundleRoot              : path.join(backupRoot, 'backup-valid'),
                          code                    : 'RESTORABLE',
                          emptySubsystems         : [],
                          priorStateEvidence      : true,
                          recoverySourceAuthorized: true,
                          restorable              : true,
                          rowTotal                : 120
                      })
                  });

            assertReadOnlyDockerCalls(calls);
            expect(result.proceed).toBe(true);
            expect(result.decision).toBe(REDEPLOY_PREFLIGHT_DECISION.PROCEED_MARKER_RECOVERED);
            expect(result.bindMountReport.clean).toBe(true);
            expect(result.bindMountReport.composeDriftEvaluated).toBe(true)
        } finally {
            await fs.remove(workRoot)
        }
    });
});

test.describe('migrateDeployment.mjs plan — read-only bind-mount drift surfacing', () => {
    test('plan flags missing host bind path and Compose drift on ingress with zero mutating Docker calls', async () => {
        const workDir      = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-migrate-plan-bind-')),
              binDir       = path.join(workDir, 'bin'),
              callLog      = path.join(workDir, 'calls.log'),
              liveDir      = path.join(workDir, 'ingress-local'),
              deletedFile  = path.join(workDir, 'Caddyfile.local-agent-os'),
              configJson   = path.join(workDir, 'config.json'),
              ingressMount = path.join(workDir, 'ingress-mounts.json'),
              emptyMounts  = path.join(workDir, 'empty-mounts.json'),
              composeJson  = path.join(workDir, 'rendered-compose.json');

        try {
            await fs.ensureDir(binDir);
            await fs.ensureDir(liveDir);
            await fs.writeFile(callLog, '');

            const parity    = await fs.readJson(path.join(repoRoot, 'ai/scripts/lint/config-leaf-parity.json')),
                  {census}  = parity.$composeDefaultParity,
                  satisfied = [...census.requiredDeploymentInputs, ...census.secrets];

            await fs.writeJson(configJson, {
                Env   : satisfied.map(key => `${key}=fixture-value`),
                Labels: {
                    'com.docker.compose.project'             : 'probe-project',
                    'com.docker.compose.project.config_files': `${path.join(repoRoot, 'deploy/cloud/docker-compose.yml')},${path.join(repoRoot, 'deploy/cloud/docker-compose.local-agent-os.yml')}`,
                    'com.docker.compose.project.working_dir' : workDir
                }
            });

            await fs.writeJson(ingressMount, [{
                Destination: '/etc/caddy/Caddyfile',
                Mode       : 'ro',
                RW         : false,
                Source     : deletedFile,
                Type       : 'bind'
            }]);
            await fs.writeJson(emptyMounts, []);
            await fs.writeJson(composeJson, {
                services: {
                    chroma        : {volumes: [{source: 'chroma-data', target: '/data', type: 'volume'}]},
                    'fleet-server': {volumes: []},
                    ingress       : {
                        profiles: ['ingress'],
                        volumes : [{read_only: true, source: liveDir, target: '/etc/caddy', type: 'bind'}]
                    },
                    'kb-server' : {volumes: []},
                    'mc-server' : {volumes: []},
                    orchestrator: {volumes: []}
                }
            });

            const dockerStub = `#!/bin/bash
printf 'docker %s\\n' "$*" >> "${callLog}"
case "$1" in
  ps)
    if [[ "$*" == *'.State'* ]]; then
      printf 'probe-chroma-1\\tchroma\\trunning\\n'
      printf 'probe-ingress-1\\tingress\\trunning\\n'
      printf 'probe-mc-server-1\\tmc-server\\trunning\\n'
      printf 'probe-kb-server-1\\tkb-server\\trunning\\n'
      printf 'probe-orchestrator-1\\torchestrator\\trunning\\n'
      printf 'probe-fleet-server-1\\tfleet-server\\trunning\\n'
    elif [[ "$*" == *'.Names'* ]]; then
      echo "probe-container-1"
    elif [[ "$*" == *'com.docker.compose.service'* ]]; then
      printf '%s\\n' chroma fleet-server ingress kb-server mc-server orchestrator
    else
      echo "probe-project"
    fi ;;
  inspect)
    if [[ "$*" == *'.Mounts'* ]]; then
      if [[ "$2" == *'ingress'* ]]; then
        cat "${ingressMount}"
      else
        cat "${emptyMounts}"
      fi
    else
      cat "${configJson}"
    fi ;;
  compose)
    cat "${composeJson}" ;;
  exec)
    echo "${TARGET_SHA}" ;;
esac
exit 0
`;

            await fs.writeFile(path.join(binDir, 'docker'), dockerStub, {mode: 0o755});
            await fs.writeFile(path.join(binDir, 'git'), `#!/bin/bash
printf 'git %s\\n' "$*" >> "${callLog}"
echo -e "${TARGET_SHA}\\trefs/heads/dev"
exit 0
`, {mode: 0o755});

            let code   = 0,
                stdout = '';

            try {
                const res = await execFileAsync(process.execPath, [
                    path.join(repoRoot, DRIVER_REL), 'plan', '--project', 'probe-project'
                ], {
                    env: {...process.env, PATH: `${binDir}:${process.env.PATH}`}
                });

                stdout = res.stdout
            } catch (error) {
                code   = error.code ?? 1;
                stdout = `${error.stdout || ''}${error.stderr || ''}`
            }

            const calls       = (await fs.readFile(callLog, 'utf8')).split('\n').filter(Boolean),
                  dockerCalls = calls.filter(line => line.startsWith('docker '));

            expect(code).toBe(1);
            expect(stdout).toContain('verdict: REFUSED');
            expect(stdout).toContain('missing-bind-mount-source: ingress:/etc/caddy/Caddyfile');
            expect(stdout).toContain('probe-ingress-1');
            expect(stdout).toContain(deletedFile);
            expect(stdout).toContain('bind-mount-compose-drift: ingress:/etc/caddy');
            expect(stdout).toContain('--profile ingress up -d --no-deps --force-recreate ingress');

            // Zero mutating Docker commands during read-only plan.
            expect(dockerCalls.some(line => /docker (compose .*\b(up|down|rm|restart|stop|start)\b|(rm|stop|start|restart|kill|create|run|volume rm)\b)/.test(line))).toBe(false);
            expect(dockerCalls.some(line => line.includes('config --format json'))).toBe(true);
            expect(dockerCalls.some(line => line.includes('inspect probe-ingress-1 --format {{json .Mounts}}'))).toBe(true)
        } finally {
            await fs.remove(workDir)
        }
    })
});
