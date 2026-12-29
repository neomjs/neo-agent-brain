import {setup} from '../../../../setup.mjs';

setup({neoConfig: {unitTestMode: true}, appConfig: {name: 'DeploymentHeapProposalTest'}});

import {test, expect}  from '@playwright/test';
import {spawnSync}     from 'node:child_process';
import fs              from 'node:fs/promises';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import ContainerHealthDiagnosisService from '../../../../../../ai/daemons/orchestrator/services/ContainerHealthDiagnosisService.mjs';
import DeploymentRuntimeAccessService  from '../../../../../../ai/daemons/orchestrator/services/DeploymentRuntimeAccessService.mjs';
import {
    createDeploymentStateSnapshot, summarizeInspect, summarizeLogs, summarizeStats
} from '../../../../../../ai/services/memory-core/helpers/deploymentStateBridgeStore.mjs';
import {
    materializeDeploymentPrescriptions, resolveDeploymentRuntimeContext
} from '../../../../../../ai/scripts/maintenance/materializeDeploymentPrescriptions.mjs';

const
    cli      = fileURLToPath(new URL('../../../../../../ai/scripts/maintenance/materializeDeploymentPrescriptions.mjs', import.meta.url)),
    compose  = fileURLToPath(new URL('../../../../../../deploy/cloud/docker-compose.yml', import.meta.url)),
    sentinel = 'private-fixture-text';

/** @summary Build the published receipt with production diagnosis, log bounds and runtime proof metadata. */
function fixture(serviceKey = 'kb-server', {memory = (serviceKey === 'kb-server' ? 1536 : 2048) * 1024 ** 2, memoryStats = {}} = {}) {
    const observedAt = Date.now() - 2000,
          target     = {serviceKey, containerId: 'fixture-one', composeProject: 'fixture'},
          startedAt  = new Date(observedAt - 60000).toISOString(),
          finishedAt = new Date(observedAt - 1000).toISOString().replace('Z', '123456Z'),
          inspect    = {
              Config    : {Cmd: ['node', '--max-old-space-size=768', 'server.mjs']},
              HostConfig: {Memory: memory},
              State     : {Status: 'exited', OOMKilled: false, ExitCode: 134, StartedAt: startedAt, FinishedAt: finishedAt}
          },
          stats     = {memory_stats: memoryStats},
          summary   = summarizeInspect(inspect, () => null),
          logs      = summarizeLogs({
              logs        : sentinel + '\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
              appliedSince: startedAt, appliedUntil: finishedAt, bounded: true
          }, 4096, {sameTarget: true}),
          runtime   = Neo.create(DeploymentRuntimeAccessService, {nowFn: () => observedAt, runtimeAccessConfig: {auditMode: 'metadata'}}),
          service   = Neo.create(ContainerHealthDiagnosisService, {nowFn: () => observedAt});

    try {
        const {churnBaseline, ...diagnosis} = service.diagnose({
            serviceKey, inspect, stats, logs, observedAt,
            nodeCommand: summary.nodeCommand, declaredHeapCeilingMb: summary.declaredHeapCeilingMb
        });

        const proofs = ['inspect', 'logs', 'stats'].map(operation =>
            runtime.createProofMetadata({operation, target, envelope: 'read-observe'}));

        return createDeploymentStateSnapshot({
            generatedAt: observedAt - 500,
            services   : [{
                schemaVersion : 1, recordType: 'deployment-service-state', serviceKey, observedAt,
                targetIdentity: {kind: 'compose-service', id: serviceKey}, status: 'available',
                inspect       : summary, stats: summarizeStats(stats), logs, diagnosis, proofs
            }]
        })
    } finally {
        runtime.destroy();
        service.destroy()
    }
}

/** @summary Run the actual host command with an empty home and no access to a Compose daemon. */
function run(root, args) {
    return spawnSync(process.execPath, [cli, ...args], {
        cwd: root, encoding: 'utf8', timeout: 10000,
        env: {HOME: root, PATH: root, NEO_HOST_DEPLOYMENT_PRESCRIPTION_ROOT: root}
    })
}

/** @summary Compare the entire fixture directory across a CLI read, including the input bytes. */
async function propose(root, snapshot, target = 'kb-server', value = '1152', extra = []) {
    const input = path.join(root, 'snapshot.json'),
          bytes = JSON.stringify(snapshot);

    await fs.mkdir(root, {recursive: true});
    await fs.writeFile(input, bytes);
    const result = run(root, ['propose-heap', '--snapshot', input, '--target', target, '--heap-mb', value, ...extra]);

    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).not.toContain(sentinel);
    expect(result.stdout + result.stderr).not.toContain(root);
    expect(await fs.readdir(root)).toEqual(['snapshot.json']);
    expect(await fs.readFile(input, 'utf8')).toBe(bytes);
    return result
}

test.describe('host heap proposal', () => {
    test('an operator value and a current diagnosis produce one read-only proposal for each API server', async ({}, info) => {
        for (const target of ['kb-server', 'mc-server']) {
            const snapshot = fixture(target),
                  result   = await propose(info.outputDir, snapshot, target),
                  service  = snapshot.services[0],
                  key      = target === 'kb-server' ? 'deploy.kbServer.heapCeilingMb' : 'deploy.mcServer.heapCeilingMb';

            expect(service.stats.memoryLimitBytes).toBeNull();
            expect(service.inspect.memoryLimitBytes).toBe((target === 'kb-server' ? 1536 : 2048) * 1024 ** 2);
            expect(result.status, result.stderr).toBe(0);
            expect(JSON.parse(result.stdout)).toEqual({
                status  : 'proposed',
                proposal: {
                    diagnosisId     : service.diagnosis.diagnosis.diagnosisId,
                    targetIdentity  : service.targetIdentity, knob: target + '-heap-ceiling', values: {[key]: 1152},
                    validatedAgainst: {observedAt: service.observedAt, context: {
                        ['runtime.' + target + '.liveMemoryLimitBytes'] : service.inspect.memoryLimitBytes,
                        ['runtime.' + target + '.declaredHeapCeilingMb']: 768
                    }}
                }
            })
        }
    });

    test('a stopped server needs a configured container limit even if stats report host RAM', async ({}, info) => {
        const memoryStats = {limit: 47 * 1024 ** 3},
              stopped     = fixture(),
              unlimited   = fixture('kb-server', {memory: 0, memoryStats}),
              legacy      = fixture('kb-server', {memoryStats});

        stopped.services[0].stats = null;
        stopped.services[0].proofs = stopped.services[0].proofs.filter(row => row.operation !== 'stats');
        expect((await propose(info.outputDir, stopped)).status).toBe(0);

        expect(unlimited.services[0].inspect.memoryLimitBytes).toBeNull();
        delete legacy.services[0].inspect.memoryLimitBytes;

        for (const snapshot of [unlimited, legacy]) {
            expect(snapshot.services[0].stats.memoryLimitBytes).toBe(memoryStats.limit);
            const result = await propose(info.outputDir, snapshot);

            expect(result.status).toBe(1);
            expect(JSON.parse(result.stdout)).toEqual({status: 'refused', reason: 'missing-runtime-bounds'})
        }
    });

    test('only one matching service and one fresh, attributed V8 death support a proposal', async ({}, info) => {
        const original = JSON.parse(JSON.stringify(fixture())),
              good     = await propose(info.outputDir, original),
              past     = Date.now() - 300000,
              future   = Date.now() + 300000;

        expect(good.status).toBe(0);
        const cases = [
            ['mismatched schema',   (row, snapshot) => snapshot.producer.schemaVersion = 2],
            ['kernel kill',         row => row.inspect.currentRun.oomKilled = true],
            ['different log host',  row => row.proofs[1].target.containerId = 'other'],
            ['prior run proof',     row => row.proofs[0].observedAt = row.observedAt - 10000],
            ['duplicate log proof', row => row.proofs.push(row.proofs[1])],
            ['duplicate inspect',   row => row.proofs.push(row.proofs[0])],
            ['missing inspect',     row => row.proofs.shift()],
            ['unbounded tail',      row => row.logs.incarnationBounded = false],
            ['earlier log run',     row => row.logs.appliedUntil = row.logs.appliedUntil.replace('123456Z', '123455Z')],
            ['unrelated failure',   row => row.logs.text = sentinel],
            ['recovered',           row => row.inspect.currentRun.status = 'running'],
            ['missing ceiling',     row => row.inspect.declaredHeapCeilingMb = null],
            ['changed ceiling',     row => row.inspect.declaredHeapCeilingMb = 896],
            ['no limit',            row => row.inspect.memoryLimitBytes = null],
            ['zero limit',          row => row.inspect.memoryLimitBytes = 0],
            ['ambiguous service',   (row, snapshot) => snapshot.services.push(row)],
            ['different service',   row => row.targetIdentity.id = 'mc-server'],
            ['wrong diagnosis',     row => row.diagnosis.diagnosis.targetIdentity.id = 'mc-server'],
            ['wrong run',           row => row.diagnosis.diagnosis.diagnosisId = sentinel],
            ['conflicting fact',    row => row.diagnosis.facts[0].details.exitCode = 1],
            ['missing authority',   row => row.diagnosis.diagnosis.evidenceFacts[0].authoritative = false],
            ['stale snapshot',      (row, snapshot) => snapshot.generatedAt = past],
            ['future snapshot',     (row, snapshot) => snapshot.generatedAt = future],
            ['stale service',       row => row.observedAt = past],
            ['future service',      row => row.observedAt = future],
            ['stale diagnosis',     row => row.diagnosis.diagnosis.observedAt = past],
            ['future diagnosis',    row => row.diagnosis.diagnosis.observedAt = future]
        ];

        for (const [label, change] of cases) {
            const snapshot = structuredClone(original);
            change(snapshot.services[0], snapshot);
            const result = await propose(info.outputDir, snapshot);

            expect(result.status, label).toBe(1);
            expect(JSON.parse(result.stdout), label).toEqual({status: 'refused', reason: expect.stringMatching(/^[a-z-]+$/)})
        }
    });

    test('strict operator input and the existing registry determine the admissible range', async ({}, info) => {
        const snapshot = fixture();

        for (const [value, expected] of [['769', 0], ['1220', 0], ['1221', 1], ['768', 1], ['0', 1], ['1152.5', 1], ['1e3', 1]]) {
            const result = await propose(info.outputDir, snapshot, 'kb-server', value);

            expect(result.status, value).toBe(expected)
        }
        expect((await propose(info.outputDir, snapshot, 'fleet-server')).status).toBe(1);
        for (const flags of [['--id', sentinel], ['--target', 'mc-server'], ['--adopt-existing-env']]) {
            expect((await propose(info.outputDir, snapshot, 'kb-server', '1152', flags)).status).toBe(1)
        }
    });

    /** @summary Approve a disposable proposal and independently resolve current deployment bounds. */
    async function approveFixture(root) {
        const proposal              = JSON.parse((await propose(root, fixture())).stdout).proposal,
              ledgerPath            = path.join(root, 'prescriptions.jsonl'),
              envPath               = path.join(root, 'active.env'),
              projectEnvPath        = path.join(root, 'project.env'),
              {context, observedAt} = proposal.validatedAgainst,
              args                  = [
                  'append', '--ledger', ledgerPath, '--id', 'approved-fixture', '--diagnosis-id', proposal.diagnosisId,
                  '--knob', proposal.knob, '--target', proposal.targetIdentity.id, '--observed-at', String(observedAt),
                  '--values', JSON.stringify(proposal.values), '--context', JSON.stringify(context)
              ];

        expect(JSON.parse(run(root, args).stdout).status).toBe('appended');
        const ledger = await fs.readFile(ledgerPath, 'utf8');
        expect(JSON.parse(run(root, args).stdout).status).toBe('replayed');
        expect(await fs.readFile(ledgerPath, 'utf8')).toBe(ledger);

        const options = {ledgerPath, envPath, projectEnvPath, ambientEnvironment: {}, adoptExistingEnv: true},
              inspect = liveMb => record => resolveDeploymentRuntimeContext(record, {
                  composeProject: 'fixture',
                  async execFileImpl(command, args) {
                      expect(command).toBe('docker');
                      if (args[0] === 'ps') {
                          expect(args).toContain('label=com.docker.compose.service=kb-server');
                          return {stdout: 'current-container\n'}
                      }
                      expect(args.slice(0, 2)).toEqual(['inspect', 'current-container']);
                      const cmd = ['node', '--max-old-space-size=' + liveMb, 'server.mjs'];
                      return {stdout: `${1536 * 1024 ** 2}\n${JSON.stringify(cmd)}\n`}
                  }
              });

        await fs.writeFile(projectEnvPath, 'NEO_MC_SERVER_HEAP_MB=1280\n');
        await materializeDeploymentPrescriptions({...options, resolveContext: inspect(768)});
        return {envPath, options, inspect}
    }

    test('a separate operator append replays once and delivery rechecks current bounds', async ({}, info) => {
        const {envPath, options, inspect} = await approveFixture(info.outputDir),
              bytes                       = await fs.readFile(envPath, 'utf8');

        expect(bytes.match(/^NEO_KB_SERVER_HEAP_MB=1152$/gm)).toHaveLength(1);
        expect(bytes).toContain('NEO_MC_SERVER_HEAP_MB=1280');
        await expect(materializeDeploymentPrescriptions({
            ...options, resolveContext: inspect(1280)
        })).rejects.toThrow(/current runtime revalidation/);
        expect(await fs.readFile(envPath, 'utf8')).toBe(bytes);
    });

    test('the checked value reaches the real Compose command and the other operator value survives', async ({}, info) => {
        test.skip(spawnSync('docker', ['compose', 'version']).status !== 0, 'Docker Compose CLI unavailable');

        const root      = info.outputDir,
              {envPath} = await approveFixture(root);

        const result = spawnSync('docker', ['compose', '-f', compose, '--env-file', envPath, 'config', '--format', 'json'], {
            encoding: 'utf8', env: {PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: 'unix://' + path.join(root, 'offline.sock')}
        });

        expect(result.status, result.stderr).toBe(0);
        const {services} = JSON.parse(result.stdout);

        expect(services['kb-server'].command.join(' ').match(/--max-old-space-size=1152\b/g)).toHaveLength(1);
        expect(services['mc-server'].command.join(' ').match(/--max-old-space-size=1280\b/g)).toHaveLength(2)
    });
});
