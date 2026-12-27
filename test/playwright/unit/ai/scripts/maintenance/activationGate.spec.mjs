import {test, expect} from '@playwright/test';
import {spawnSync}    from 'node:child_process';
import fs             from 'node:fs/promises';
import os             from 'node:os';
import path           from 'node:path';

import {
    ACTIVATION_DECISION,
    buildActivationReceipt,
    REFUSAL_REASON,
    RESTORABLE_VERDICT
} from '../../../../../../ai/services/shared/activationReceipt.mjs';
import {
    authorizeDurableActivation,
    computeContainerConfigDigest,
    isOneOffComposeContainer,
    observeCurrentImageIds,
    observeExpectedComposeConfigHashes,
    observeTargetConfigDigest,
    parseActivationGateArgs,
    parseComposeConfigHashes,
    POST_ACTIVATION_REFUSAL_REASON,
    readDurableActivationReceipt,
    verifyPostActivationContainers,
    writeDurableActivationReceipt
} from '../../../../../../ai/scripts/maintenance/activationGate.mjs';
import {runRedeployPreflight} from '../../../../../../ai/scripts/maintenance/redeployPreflight.mjs';

const
    repoRoot       = path.resolve(process.cwd()),
    gateScriptPath = path.join(repoRoot, 'ai/scripts/maintenance/activationGate.mjs'),
    pipelinePath   = path.join(repoRoot, 'ai/examples/cloud-deployment/deploy-pipeline.sh'),
    PROJECT        = 'neo-activation-test',
    STAGE_ID       = 'stage-receipt:sha256-abcdef012345',
    HASH_MC_OLD    = '1'.repeat(64),
    HASH_MC_NEW    = '2'.repeat(64),
    HASH_KB_OLD    = '3'.repeat(64),
    HASH_KB_NEW    = '4'.repeat(64),
    OBSERVED_AT    = '2026-12-26T22:00:00.000Z',
    AUTH_NOW       = '2026-12-26T22:01:00.000Z',
    VERIFY_NOW     = '2026-12-26T22:02:00.000Z',
    RUN_ID         = '11111111-2222-4333-8444-555555555555';

/**
 * Builds a realistic `docker inspect` container record for tests.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function makeInspectedContainer({
    id                = null,
    name              = '/neo-activation-test-mc-server-1',
    service           = 'mc-server',
    configHash        = HASH_MC_OLD,
    image             = 'sha256:old-image-digest',
    imageRef          = 'neo-agent-os:local',
    oneOff            = false,
    revisionLabel     = 'a'.repeat(40),
    entrypoint        = ['docker-entrypoint.sh'],
    cmd               = ['node', './ai/mcp/server/memory-core/mcp-stdio.mjs'],
    env               = ['NEO_AUTH_MODE=github-pat', 'NEO_TRANSPORT=streamable-http'],
    healthcheckTest   = ['CMD', 'node', './ai/scripts/diagnostics/mcpHealthcheck.mjs', '--expected-status', 'healthy'],
    running           = true
} = {}) {
    return {
        Id    : id ?? `container-${service}`,
        Image : image,
        Name  : name,
        State : {Running: running},
        Config: {
            Cmd        : cmd,
            Entrypoint : entrypoint,
            Env        : env,
            Healthcheck: {
                Interval   : 30_000_000_000,
                Retries    : 4,
                StartPeriod: 45_000_000_000,
                Test       : healthcheckTest,
                Timeout    : 15_000_000_000
            },
            Image : imageRef,
            Labels: {
                'com.docker.compose.config-hash'    : configHash,
                ...(oneOff ? {'com.docker.compose.oneoff': 'True'} : {}),
                'com.docker.compose.project'       : PROJECT,
                'com.docker.compose.service'       : service,
                'org.opencontainers.image.revision': revisionLabel
            }
        }
    }
}

/**
 * Builds an injectable `execFileFn` modeling `docker ps`, `docker inspect`, `docker image inspect`,
 * and `docker compose config --hash=*`.
 * @param {Object} state
 * @returns {Function}
 */
function createFakeDockerExec(state) {
    return async (file, args) => {
        if (file !== 'docker') {
            throw new Error(`Unexpected binary: ${file}`)
        }

        if (args[0] === 'ps') {
            if (state.psError) {
                throw new Error(state.psError)
            }
            return {stdout: state.containers.map(c => c.Id).join('\n'), stderr: ''}
        }

        if (args[0] === 'inspect') {
            if (state.inspectError) {
                throw new Error(state.inspectError)
            }
            return {stdout: JSON.stringify(state.containers), stderr: ''}
        }

        if (args[0] === 'image' && args[1] === 'inspect') {
            if (state.imageInspectError) {
                throw new Error(state.imageInspectError)
            }
            const refs = args.slice(2),
                  rows = refs.map(ref => {
                      const override = state.imageIds?.[ref];

                      if (override) {
                          return {Id: override}
                      }

                      const matching = (state.containers || []).find(c => !isOneOffComposeContainer(c) && c?.Config?.Image === ref);

                      return {Id: matching?.Image ?? 'sha256:old-image-digest'}
                  });

            return {stdout: JSON.stringify(rows), stderr: ''}
        }

        if (args[0] === 'compose' && args.includes('--hash=*')) {
            if (state.composeHashError) {
                throw new Error(state.composeHashError)
            }
            const lines = Object.entries(state.expectedHashes || {}).map(([svc, hash]) => `${svc} ${hash}`);

            return {stdout: lines.join('\n'), stderr: ''}
        }

        throw new Error(`Unexpected docker args: ${args.join(' ')}`)
    }
}

test.describe('computeContainerConfigDigest — resolved container config, never image/label', () => {
    test('image digest and OCI revision label changes do NOT alter targetConfigDigest, while healthcheck/cmd/env/config-hash DO', () => {
        const base = makeInspectedContainer();

        // Image rebuild alone (same container contract) MUST produce the identical digest — proving
        // the binding reads container config and never image digest or OCI revision label.
        const rebuiltImageOnly = makeInspectedContainer({
            image        : 'sha256:brand-new-image-digest',
            revisionLabel: 'f'.repeat(40)
        });

        expect(computeContainerConfigDigest([rebuiltImageOnly], {composeProject: PROJECT}))
            .toBe(computeContainerConfigDigest([base], {composeProject: PROJECT}));

        // Each frozen container-create contract dimension MUST change the digest.
        const healthcheckChanged = makeInspectedContainer({
            healthcheckTest: ['CMD', 'node', './ai/scripts/diagnostics/mcpHealthcheck.mjs', '--expected-status', 'healthy,degraded']
        });
        const cmdChanged = makeInspectedContainer({
            cmd: ['node', '--max-old-space-size=4096', './ai/mcp/server/memory-core/mcp-stdio.mjs']
        });
        const envChanged = makeInspectedContainer({
            env: ['NEO_AUTH_MODE=github-pat', 'NEO_TRANSPORT=streamable-http', 'NEO_EXTRA=1']
        });
        const hashChanged = makeInspectedContainer({configHash: HASH_MC_NEW});

        const baseDigest = computeContainerConfigDigest([base], {composeProject: PROJECT});

        expect(computeContainerConfigDigest([healthcheckChanged], {composeProject: PROJECT})).not.toBe(baseDigest);
        expect(computeContainerConfigDigest([cmdChanged],         {composeProject: PROJECT})).not.toBe(baseDigest);
        expect(computeContainerConfigDigest([envChanged],         {composeProject: PROJECT})).not.toBe(baseDigest);
        expect(computeContainerConfigDigest([hashChanged],        {composeProject: PROJECT})).not.toBe(baseDigest);

        // Container order and env array order are canonicalized deterministically.
        const kb = makeInspectedContainer({name: '/neo-activation-test-kb-server-1', service: 'kb-server', configHash: HASH_KB_OLD});

        expect(computeContainerConfigDigest([base, kb], {composeProject: PROJECT}))
            .toBe(computeContainerConfigDigest([kb, base], {composeProject: PROJECT}))
    });

    test('parseComposeConfigHashes parses deterministic sorted service hashes and rejects garbage', () => {
        expect(parseComposeConfigHashes(`mc-server ${HASH_MC_NEW}\nkb-server ${HASH_KB_NEW}\n`))
            .toEqual({'kb-server': HASH_KB_NEW, 'mc-server': HASH_MC_NEW});
        expect(() => parseComposeConfigHashes('mc-server not-a-hash')).toThrow(/Unparseable/)
    })
});

test.describe('activationGate — durable pre-mutation closure and post-mutation container verification', () => {
    let tmpDir;

    test.beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-activation-gate-'))
    });

    test.afterEach(async () => {
        await fs.rm(tmpDir, {force: true, recursive: true})
    });

    test('AC1/AC2/AC3/AC4: refuses every invalid receipt class (missing, malformed, non-RESTORABLE, stale, post-mutation, stage mismatch, target config drift)', async () => {
        const preContainers = [
            makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD}),
            makeInspectedContainer({name: '/neo-activation-test-kb-server-1', service: 'kb-server', configHash: HASH_KB_OLD})
        ];
        const dockerState = {containers: preContainers},
              execFileFn  = createFakeDockerExec(dockerState),
              observed    = await observeTargetConfigDigest({composeProject: PROJECT, execFileFn}),
              receiptPath = path.join(tmpDir, 'preflight-receipt.json'),
              outPath     = path.join(tmpDir, 'authorized-receipt.json');

        // 1. Missing receipt -> no-receipt
        const missing = await authorizeDurableActivation({
            composeProject        : PROJECT,
            execFileFn,
            now                   : AUTH_NOW,
            outputReceiptPath     : outPath,
            receiptPath,
            runId                 : RUN_ID,
            selectedStageReceiptId: STAGE_ID
        });

        expect(missing.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(missing.reason).toBe(REFUSAL_REASON.noReceipt);

        // 2. Corrupt JSON -> receipt-malformed
        await fs.writeFile(receiptPath, '{not-json', 'utf8');
        const corrupt = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, outputReceiptPath: outPath,
            receiptPath, runId: RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(corrupt.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(corrupt.reason).toBe(REFUSAL_REASON.receiptMalformed);

        // 3. Non-RESTORABLE receipt (incl. PROCEED_INITIALIZING) -> preflight-not-restorable
        await writeDurableActivationReceipt({
            receipt: buildActivationReceipt({
                composeProject    : PROJECT,
                observedAt        : OBSERVED_AT,
                stageReceiptId    : STAGE_ID,
                targetConfigDigest: observed.digest,
                verdictCode       : 'PROCEED_INITIALIZING'
            }),
            receiptPath
        });
        const nonRestorable = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, outputReceiptPath: outPath,
            receiptPath, runId: RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(nonRestorable.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(nonRestorable.reason).toBe(REFUSAL_REASON.preflightNotRestorable);

        // Write a valid RESTORABLE receipt for remaining refusal & positive tests.
        await writeDurableActivationReceipt({
            receipt: buildActivationReceipt({
                bundleRoot        : path.join(tmpDir, 'backup-001'),
                composeProject    : PROJECT,
                observedAt        : OBSERVED_AT,
                stageReceiptId    : STAGE_ID,
                targetConfigDigest: observed.digest,
                verdictCode       : RESTORABLE_VERDICT
            }),
            receiptPath
        });

        // 4. Stale receipt -> receipt-stale
        const stale = await authorizeDurableActivation({
            composeProject   : PROJECT, execFileFn, maxReceiptAgeMs: 30_000, now: AUTH_NOW,
            outputReceiptPath: outPath, receiptPath, runId: RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(stale.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(stale.reason).toBe(REFUSAL_REASON.receiptStale);

        // 5. Receipt observed AT OR AFTER firstMutationAt -> receipt-not-pre-mutation
        const postMutation = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, firstMutationAt: '2026-12-26T21:59:59.000Z',
            now           : AUTH_NOW, outputReceiptPath: outPath, receiptPath, runId: RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(postMutation.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(postMutation.reason).toBe(REFUSAL_REASON.receiptNotPreMutation);

        // 6. Stage receipt mismatch -> stage-binding-mismatch
        const wrongStage = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, outputReceiptPath: outPath,
            receiptPath, runId: RUN_ID, selectedStageReceiptId: 'stage-receipt:different'
        });

        expect(wrongStage.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(wrongStage.reason).toBe(REFUSAL_REASON.stageBindingMismatch);

        // 7. Live container contract drifted before mutation -> target-binding-mismatch
        dockerState.containers = [
            makeInspectedContainer({
                service        : 'mc-server',
                configHash     : HASH_MC_OLD,
                healthcheckTest: ['CMD', 'node', './ai/scripts/diagnostics/mcpHealthcheck.mjs', '--drifted']
            }),
            preContainers[1]
        ];
        const drifted = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, outputReceiptPath: outPath,
            receiptPath, runId: RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(drifted.decision).toBe(ACTIVATION_DECISION.refuse);
        expect(drifted.reason).toBe(REFUSAL_REASON.targetBindingMismatch);

        // No refusal above wrote an authorized output receipt.
        expect((await readDurableActivationReceipt({receiptPath: outPath})).present).toBe(false);

        // 8. Positive control: restore matching containers -> authorizes and writes durable receipt.
        dockerState.containers = preContainers;
        const authorized = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, outputReceiptPath: outPath,
            receiptPath, runId: RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(authorized.decision).toBe(ACTIVATION_DECISION.authorize);
        expect(authorized.reason).toBeNull();
        expect(authorized.receiptAgeMs).toBe(60_000);
        expect(authorized.receipt.status).toBe('authorized');
        expect(authorized.receipt.firstMutationAt).toBe(AUTH_NOW);
        expect(authorized.receipt.runId).toBe(RUN_ID)
    });

    test('AC4 (Ada 5427317933 third state): rebuild without container recreation FAILS verify-post; full recreation PASSES', async () => {
        const preContainers = [
            makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD}),
            makeInspectedContainer({name: '/neo-activation-test-kb-server-1', service: 'kb-server', configHash: HASH_KB_OLD})
        ];
        const dockerState = {
            containers    : preContainers,
            expectedHashes: {'kb-server': HASH_KB_NEW, 'mc-server': HASH_MC_NEW}
        };
        const execFileFn  = createFakeDockerExec(dockerState),
              observed    = await observeTargetConfigDigest({composeProject: PROJECT, execFileFn}),
              receiptPath = path.join(tmpDir, 'activation-receipt.json');

        await writeDurableActivationReceipt({
            receipt: buildActivationReceipt({
                bundleRoot        : path.join(tmpDir, 'backup-001'),
                composeProject    : PROJECT,
                observedAt        : OBSERVED_AT,
                stageReceiptId    : STAGE_ID,
                targetConfigDigest: observed.digest,
                verdictCode       : RESTORABLE_VERDICT
            }),
            receiptPath
        });

        const auth = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, receiptPath,
            runId         : RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(auth.decision).toBe(ACTIVATION_DECISION.authorize);

        // Half-applied third state: images were rebuilt (new OCI revision label + new image digest),
        // kb-server was recreated, but mc-server container still carries HASH_MC_OLD from before.
        dockerState.containers = [
            makeInspectedContainer({
                service      : 'mc-server',
                configHash   : HASH_MC_OLD,
                image        : 'sha256:new-image',
                revisionLabel: 'b'.repeat(40)
            }),
            makeInspectedContainer({
                name         : '/neo-activation-test-kb-server-1',
                service      : 'kb-server',
                configHash   : HASH_KB_NEW,
                image        : 'sha256:new-image',
                revisionLabel: 'b'.repeat(40)
            })
        ];

        const halfApplied = await verifyPostActivationContainers({
            composeFiles  : ['deploy/cloud/docker-compose.yml'],
            composeProject: PROJECT,
            execFileFn,
            now           : VERIFY_NOW,
            receiptPath,
            runId         : RUN_ID
        });

        expect(halfApplied.verified).toBe(false);
        expect(halfApplied.reason).toBe(POST_ACTIVATION_REFUSAL_REASON.configHashDrift);
        expect(halfApplied.driftedServices).toEqual([{
            expectedHash: HASH_MC_NEW,
            observedHash: HASH_MC_OLD,
            service     : 'mc-server'
        }]);

        // Full container recreation: both containers carry the pinned Compose hashes and are running.
        dockerState.containers = [
            makeInspectedContainer({
                service        : 'mc-server',
                configHash     : HASH_MC_NEW,
                healthcheckTest: ['CMD', 'node', './ai/scripts/diagnostics/mcpHealthcheck.mjs', '--expected-status', 'healthy,degraded']
            }),
            makeInspectedContainer({
                name      : '/neo-activation-test-kb-server-1',
                service   : 'kb-server',
                configHash: HASH_KB_NEW
            })
        ];

        const verified = await verifyPostActivationContainers({
            composeFiles  : ['deploy/cloud/docker-compose.yml'],
            composeProject: PROJECT,
            execFileFn,
            now           : VERIFY_NOW,
            receiptPath,
            runId         : RUN_ID
        });

        expect(verified.verified).toBe(true);
        expect(verified.reason).toBeNull();
        expect(verified.verifiedServices).toEqual(['kb-server', 'mc-server']);
        expect(verified.verifiedImages).toEqual({
            'kb-server': 'sha256:old-image-digest',
            'mc-server': 'sha256:old-image-digest'
        });
        expect(verified.receipt.status).toBe('verified');
        expect(verified.receipt.postMutationTargetConfigDigest).not.toBe(observed.digest)
    });

    test('AC4 (RA-2): image rebuilt for a new revision with IDENTICAL Compose config hash fails verify-post until the container is recreated', async () => {
        const oldImageId    = 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
              newImageId    = 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
              preContainers = [
                  makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD, image: oldImageId, imageRef: 'neo-agent-os-mc:local'}),
                  makeInspectedContainer({name: '/neo-activation-test-kb-server-1', service: 'kb-server', configHash: HASH_KB_OLD, image: oldImageId, imageRef: 'neo-agent-os-kb:local'})
              ],
              dockerState   = {
                  containers    : preContainers,
                  expectedHashes: {'kb-server': HASH_KB_OLD, 'mc-server': HASH_MC_OLD},
                  imageIds      : {'neo-agent-os-kb:local': oldImageId, 'neo-agent-os-mc:local': oldImageId}
              },
              execFileFn    = createFakeDockerExec(dockerState),
              observed      = await observeTargetConfigDigest({composeProject: PROJECT, execFileFn}),
              receiptPath   = path.join(tmpDir, 'image-only-receipt.json');

        await writeDurableActivationReceipt({
            receipt: buildActivationReceipt({
                bundleRoot        : path.join(tmpDir, 'backup-001'),
                composeProject    : PROJECT,
                observedAt        : OBSERVED_AT,
                stageReceiptId    : STAGE_ID,
                targetConfigDigest: observed.digest,
                verdictCode       : RESTORABLE_VERDICT
            }),
            receiptPath
        });

        const auth = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, receiptPath,
            runId         : RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(auth.decision).toBe(ACTIVATION_DECISION.authorize);

        // Real Compose omits `build` args from `com.docker.compose.config-hash`: rebuild changes ONLY
        // the image ID pointed to by `neo-agent-os-mc:local`, while config hashes stay identical.
        // Without container recreation, mc-server still runs `oldImageId` and MUST fail closed.
        dockerState.imageIds['neo-agent-os-mc:local'] = newImageId;
        dockerState.imageIds['neo-agent-os-kb:local'] = newImageId;
        dockerState.containers = [
            makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD, image: oldImageId, imageRef: 'neo-agent-os-mc:local'}),
            makeInspectedContainer({name: '/neo-activation-test-kb-server-1', service: 'kb-server', configHash: HASH_KB_OLD, image: newImageId, imageRef: 'neo-agent-os-kb:local'})
        ];

        const staleImage = await verifyPostActivationContainers({
            composeFiles  : ['deploy/cloud/docker-compose.yml'],
            composeProject: PROJECT,
            execFileFn,
            now           : VERIFY_NOW,
            receiptPath,
            runId         : RUN_ID
        });

        expect(staleImage.verified).toBe(false);
        expect(staleImage.reason).toBe(POST_ACTIVATION_REFUSAL_REASON.imageDrift);
        expect(staleImage.driftedImages).toEqual([{
            currentImageId: newImageId,
            imageRef      : 'neo-agent-os-mc:local',
            runningImageId: oldImageId,
            service       : 'mc-server'
        }]);

        // Once mc-server is recreated from the rebuilt image, verify-post succeeds and records the new image IDs.
        dockerState.containers = [
            makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD, image: newImageId, imageRef: 'neo-agent-os-mc:local'}),
            makeInspectedContainer({name: '/neo-activation-test-kb-server-1', service: 'kb-server', configHash: HASH_KB_OLD, image: newImageId, imageRef: 'neo-agent-os-kb:local'})
        ];

        const recreated = await verifyPostActivationContainers({
            composeFiles  : ['deploy/cloud/docker-compose.yml'],
            composeProject: PROJECT,
            execFileFn,
            now           : VERIFY_NOW,
            receiptPath,
            runId         : RUN_ID
        });

        expect(recreated.verified).toBe(true);
        expect(recreated.verifiedImages).toEqual({'kb-server': newImageId, 'mc-server': newImageId});
        expect(await observeCurrentImageIds({execFileFn, imageRefs: ['neo-agent-os-mc:local']})).toEqual({'neo-agent-os-mc:local': newImageId})
    });

    test('RA-3: one-off compose run containers (com.docker.compose.oneoff=True) never break pre-mutation binding or post-mutation verification', async () => {
        const runningMc = makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD, running: true}),
              exitedRun = makeInspectedContainer({
                  id        : 'container-mc-server-run-1',
                  name      : '/neo-activation-test-mc-server-run-abc123',
                  service   : 'mc-server',
                  configHash: HASH_MC_OLD,
                  oneOff    : true,
                  running   : false
              }),
              dockerState = {
                  containers    : [runningMc],
                  expectedHashes: {'mc-server': HASH_MC_OLD}
              },
              execFileFn  = createFakeDockerExec(dockerState),
              observed    = await observeTargetConfigDigest({composeProject: PROJECT, execFileFn}),
              receiptPath = path.join(tmpDir, 'oneoff-receipt.json');

        await writeDurableActivationReceipt({
            receipt: buildActivationReceipt({
                bundleRoot        : path.join(tmpDir, 'backup-001'),
                composeProject    : PROJECT,
                observedAt        : OBSERVED_AT,
                stageReceiptId    : STAGE_ID,
                targetConfigDigest: observed.digest,
                verdictCode       : RESTORABLE_VERDICT
            }),
            receiptPath
        });

        // A one-off container starts between preflight and authorize -> digest must stay identical.
        dockerState.containers = [runningMc, exitedRun];

        const auth = await authorizeDurableActivation({
            composeProject: PROJECT, execFileFn, now: AUTH_NOW, receiptPath,
            runId         : RUN_ID, selectedStageReceiptId: STAGE_ID
        });

        expect(auth.decision).toBe(ACTIVATION_DECISION.authorize);
        expect(auth.observedTargetConfigDigest).toBe(observed.digest);

        // An exited one-off container of mc-server alongside the running mc-server must not trigger container-not-running.
        const post = await verifyPostActivationContainers({
            composeFiles  : ['deploy/cloud/docker-compose.yml'],
            composeProject: PROJECT,
            execFileFn,
            now           : VERIFY_NOW,
            receiptPath,
            runId         : RUN_ID
        });

        expect(post.verified).toBe(true);
        expect(post.verifiedServices).toEqual(['mc-server'])
    });

    test('redeployPreflight emits a durable RESTORABLE activation receipt when --activation-receipt is requested', async () => {
        const backupRoot  = path.join(tmpDir, 'backups'),
              receiptPath = path.join(tmpDir, 'emitted-activation.json'),
              digest      = computeContainerConfigDigest([makeInspectedContainer()], {composeProject: PROJECT});

        await fs.mkdir(backupRoot, {recursive: true});
        await fs.writeFile(path.join(backupRoot, '.deployment-initialized'), JSON.stringify({decision: 'PROCEED_INITIALIZING'}));

        const result = await runRedeployPreflight({
            activationReceiptPath      : receiptPath,
            backupRoot,
            composeProject             : PROJECT,
            initializeRequested        : false,
            logger                     : {error: () => {}, log: () => {}, warn: () => {}},
            observedAt                 : OBSERVED_AT,
            observeTargetConfigDigestFn: async () => ({containerCount: 1, digest, services: ['mc-server']}),
            probeFn                    : async () => ({
                bundleRoot              : path.join(backupRoot, 'backup-2026-12-26'),
                code                    : RESTORABLE_VERDICT,
                emptySubsystems         : [],
                priorStateEvidence      : true,
                reason                  : 'verified',
                recoverySourceAuthorized: true,
                rowTotal                : 42
            }),
            stageReceiptId             : STAGE_ID
        });

        expect(result.proceed).toBe(true);
        expect(result.activationReceiptPath).toBe(receiptPath);

        const loaded = await readDurableActivationReceipt({receiptPath});

        expect(loaded.present).toBe(true);
        expect(loaded.malformed).toBe(false);
        expect(loaded.receipt).toMatchObject({
            composeProject     : PROJECT,
            observedAt         : OBSERVED_AT,
            preflightRestorable: true,
            schemaVersion      : 1,
            stageReceiptId     : STAGE_ID,
            targetConfigDigest : digest,
            verdictCode        : RESTORABLE_VERDICT
        })
    });

    test('CLI black-box: activationGate.mjs exits 1 on missing receipt and unknown mode', () => {
        const missingRes = spawnSync(process.execPath, [
            gateScriptPath, 'authorize',
            '--receipt', path.join(tmpDir, 'does-not-exist.json'),
            '--stage-receipt-id', STAGE_ID,
            '--compose-project', PROJECT,
            '--json'
        ], {encoding: 'utf8'});

        expect(missingRes.status).toBe(1);
        expect(JSON.parse(missingRes.stdout)).toMatchObject({
            decision: ACTIVATION_DECISION.refuse,
            reason  : REFUSAL_REASON.noReceipt
        });

        expect(() => parseActivationGateArgs(['unknown-mode'])).toThrow(/Unknown activationGate mode/);
        expect(() => parseActivationGateArgs(['authorize', '--max-age-ms', '0'])).toThrow(/positive finite/);
        expect(() => parseActivationGateArgs(['authorize', '--now', '2026-12-01T10:00:01.000Z'])).toThrow(/Unknown option: --now/);
        expect(() => parseActivationGateArgs(['authorize', '--first-mutation-at', '2026-12-01T10:00:01.000Z'])).toThrow(/Unknown option: --first-mutation-at/);

        const nowBypass = spawnSync(process.execPath, [
            gateScriptPath, 'authorize',
            '--receipt', path.join(tmpDir, 'does-not-exist.json'),
            '--stage-receipt-id', STAGE_ID,
            '--compose-project', PROJECT,
            '--now', '2026-12-01T10:00:01.000Z'
        ], {encoding: 'utf8'});

        expect(nowBypass.status).toBe(1);
        expect(nowBypass.stderr).toContain('Unknown option: --now');

        const mutationBypass = spawnSync(process.execPath, [
            gateScriptPath, 'authorize',
            '--receipt', path.join(tmpDir, 'does-not-exist.json'),
            '--stage-receipt-id', STAGE_ID,
            '--compose-project', PROJECT,
            '--first-mutation-at', '2026-12-01T10:00:01.000Z'
        ], {encoding: 'utf8'});

        expect(mutationBypass.status).toBe(1);
        expect(mutationBypass.stderr).toContain('Unknown option: --first-mutation-at')
    });

    test('CLI black-box: deploy-pipeline.sh invokes real activationGate authorize -> compose up -> verify-post -> delivery receipt, and aborts on half-applied container drift', async () => {
        const binDir           = path.join(tmpDir, 'bin'),
              composeFile      = path.join(tmpDir, 'docker-compose.yml'),
              prescriptionRoot = path.join(tmpDir, 'prescriptions'),
              backupRoot       = path.join(tmpDir, 'backups'),
              dockerLog        = path.join(tmpDir, 'docker.log'),
              stateFile        = path.join(tmpDir, 'docker-state.json'),
              commitSha        = 'a'.repeat(40);

        await fs.mkdir(binDir, {recursive: true});
        await fs.mkdir(backupRoot, {recursive: true});
        await fs.writeFile(composeFile, 'services: {}\n');
        await fs.writeFile(path.join(backupRoot, '.deployment-initialized'), JSON.stringify({decision: 'PROCEED_INITIALIZING'}));
        await fs.writeFile(dockerLog, '');

        // Create a real verifiable RESTORABLE backup bundle via the actual backup integrity contract?
        // No: test the real `activationGate.mjs` CLI directly inside `deploy-pipeline.sh` by having a
        // lightweight `node` wrapper delegate `activationGate.mjs`, `materializeDeploymentPrescriptions.mjs`,
        // and `randomUUID` to REAL Node while stubbing only `redeployPreflight.mjs` to emit a real
        // durable RESTORABLE activation receipt (avoiding SQLite/Chroma backup fixture setup in bash).
        const oldImgId      = 'sha256:old-img-blackbox',
              newImgId      = 'sha256:new-img-blackbox',
              preContainer  = makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD, image: oldImgId}),
              postContainer = makeInspectedContainer({service: 'mc-server', configHash: HASH_MC_OLD, image: newImgId});

        await fs.writeFile(stateFile, JSON.stringify({
            currentImageId: newImgId,
            imageAfterUp  : newImgId,
            recreated     : false
        }));

        // Fake `git` answering the 40-hex commit peel probe.
        await fs.writeFile(path.join(binDir, 'git'), [
            '#!/usr/bin/env bash',
            'if [ "$1" = "-C" ] && [ "$3" = "init" ]; then exit 0; fi',
            'if [ "$1" = "-C" ] && [ "$3" = "fetch" ]; then exit 0; fi',
            `if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ]; then printf '%s\\n' '${commitSha}'; exit 0; fi`,
            'if [ "$1" = "-C" ] && [ "$3" = "describe" ]; then echo "test-host"; exit 0; fi',
            'exit 0'
        ].join('\n'), {mode: 0o755});

        // Fake `docker` serving real JSON for `ps`, `inspect`, `image inspect`, `compose config --hash=*`, and logging `compose up`.
        const fakeDockerJs = path.join(binDir, 'fake-docker.mjs');

        await fs.writeFile(fakeDockerJs, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(dockerLog)}, args.join(' ') + '\\n');
const pre  = ${JSON.stringify(preContainer)};
const post = ${JSON.stringify(postContainer)};
if (args[0] === 'ps') {
    process.stdout.write('container-mc-server\\n');
    process.exit(0);
}
if (args[0] === 'inspect') {
    const active = state.recreated && state.imageAfterUp === ${JSON.stringify(newImgId)} ? post : pre;
    process.stdout.write(JSON.stringify([active]));
    process.exit(0);
}
if (args[0] === 'image' && args[1] === 'inspect') {
    const refs = args.slice(2);
    process.stdout.write(JSON.stringify(refs.map(() => ({Id: state.currentImageId}))));
    process.exit(0);
}
if (args[0] === 'compose' && args.includes('--hash=*')) {
    process.stdout.write('mc-server ' + ${JSON.stringify(HASH_MC_OLD)} + '\\n');
    process.exit(0);
}
if (args[0] === 'compose' && args.includes('up')) {
    state.recreated = true;
    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
    process.exit(0);
}
process.exit(0);
`, 'utf8');

        await fs.writeFile(path.join(binDir, 'docker'), `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeDockerJs)} "$@"\n`, {mode: 0o755});

        // Node wrapper: real Node runs `activationGate.mjs`, `materializeDeploymentPrescriptions.mjs`, and `-e randomUUID`;
        // `redeployPreflight.mjs` writes a real durable RESTORABLE activation receipt bound to live `docker inspect`.
        const preflightStubJs = path.join(binDir, 'stub-preflight.mjs');

        await fs.writeFile(preflightStubJs, `
import {buildActivationReceipt, RESTORABLE_VERDICT} from ${JSON.stringify(path.join(repoRoot, 'ai/services/shared/activationReceipt.mjs'))};
import {observeTargetConfigDigest, writeDurableActivationReceipt} from ${JSON.stringify(gateScriptPath)};
const args = process.argv.slice(2);
const get = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const composeProject = get('--compose-project');
const receiptPath    = get('--activation-receipt');
const stageReceiptId = get('--stage-receipt-id');
const observed       = await observeTargetConfigDigest({composeProject});
await writeDurableActivationReceipt({
    receiptPath,
    receipt: buildActivationReceipt({
        bundleRoot        : '/tmp/verified-bundle',
        composeProject,
        observedAt        : new Date().toISOString(),
        stageReceiptId    : process.env.FORCE_BAD_STAGE_ID || stageReceiptId,
        targetConfigDigest: observed.digest,
        verdictCode       : RESTORABLE_VERDICT
    })
});
`, 'utf8');

        await fs.writeFile(path.join(binDir, 'node'), [
            '#!/usr/bin/env bash',
            'if [[ "$1" == *"redeployPreflight.mjs" ]]; then',
            `    shift; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(preflightStubJs)} "$@"`,
            'fi',
            `exec ${JSON.stringify(process.execPath)} "$@"`
        ].join('\n'), {mode: 0o755});

        const baseEnv = {
            ...process.env,
            NEO_BACKUP_PATH                      : backupRoot,
            NEO_DEPLOY_COMPOSE_FILE              : composeFile,
            NEO_DEPLOY_PROJECT_NAME              : PROJECT,
            NEO_HOST_DEPLOYMENT_PRESCRIPTION_ROOT: prescriptionRoot,
            NEO_REF                              : commitSha,
            NEO_STAGE_RECEIPT_ID                 : STAGE_ID,
            PATH                                 : `${binDir}:${process.env.PATH}`
        };

        // Case 1: Mismatched stageReceiptId -> real activationGate.mjs REFUSES before `compose up`!
        const badStage = spawnSync('bash', [pipelinePath], {
            cwd     : repoRoot,
            encoding: 'utf8',
            env     : {...baseEnv, FORCE_BAD_STAGE_ID: 'stage-receipt:other'}
        });

        expect(badStage.status).toBe(1);
        expect(badStage.stderr).toContain('stage-binding-mismatch');
        const logAfterBadStage = await fs.readFile(dockerLog, 'utf8');

        expect(logAfterBadStage).not.toContain('compose --env-file');

        // Case 2: Half-applied third state (image rebuilt to newImgId with identical Compose config hash,
        // but container was NOT recreated and still runs oldImgId) -> real activationGate.mjs verify-post
        // FAILS CLOSED with image-drift before delivery-receipt.json!
        await fs.writeFile(dockerLog, '');
        await fs.writeFile(stateFile, JSON.stringify({currentImageId: newImgId, imageAfterUp: oldImgId, recreated: false}));

        const halfApplied = spawnSync('bash', [pipelinePath], {
            cwd     : repoRoot,
            encoding: 'utf8',
            env     : baseEnv
        });

        expect(halfApplied.status).toBe(1);
        expect(halfApplied.stderr).toContain('image-drift');

        // Case 3: Full happy path -> authorize + compose up + verify-post + delivery-receipt.json all succeed!
        await fs.writeFile(dockerLog, '');
        await fs.writeFile(stateFile, JSON.stringify({currentImageId: newImgId, imageAfterUp: newImgId, recreated: false}));

        const good = spawnSync('bash', [pipelinePath], {
            cwd     : repoRoot,
            encoding: 'utf8',
            env     : baseEnv
        });

        expect(good.status, `${good.stdout}\n${good.stderr}`).toBe(0);
        expect(good.stdout).toContain('[activation-gate] AUTHORIZED');
        expect(good.stdout).toContain('[activation-gate] VERIFIED (1 service(s)');

        const runDirs       = await fs.readdir(path.join(prescriptionRoot, 'runs'));
        let   verifiedFound = false;

        for (const runDir of runDirs) {
            const actPath = path.join(prescriptionRoot, 'runs', runDir, 'activation-receipt.json'),
                  delPath = path.join(prescriptionRoot, 'runs', runDir, 'delivery-receipt.json');

            try {
                const act = JSON.parse(await fs.readFile(actPath, 'utf8'));

                if (act.status === 'verified') {
                    verifiedFound = true;
                    expect(act.stageReceiptId).toBe(STAGE_ID);
                    expect(act.verifiedServices).toEqual(['mc-server']);
                    expect(JSON.parse(await fs.readFile(delPath, 'utf8')).deployedRevision).toBe(commitSha)
                }
            } catch {
                // Earlier failed runs have no delivery receipt.
            }
        }

        expect(verifiedFound).toBe(true)
    });

    test('observeExpectedComposeConfigHashes builds exact compose argv with env-file, ordered -f, -p, and profiles', async () => {
        let   capturedArgs = null;
        const hashes       = await observeExpectedComposeConfigHashes({
            composeFiles  : ['/tmp/base.yml', '/tmp/overlay.yml'],
            composeProject: PROJECT,
            envFile       : '/tmp/active.env',
            execFileFn    : async (file, args) => {
                capturedArgs = [file, ...args];
                return {stdout: `mc-server ${HASH_MC_NEW}\n`, stderr: ''}
            },
            profiles      : ['cloud', 'ingress']
        });

        expect(capturedArgs).toEqual([
            'docker', 'compose',
            '--env-file', '/tmp/active.env',
            '-f', '/tmp/base.yml',
            '-f', '/tmp/overlay.yml',
            '-p', PROJECT,
            '--profile', 'cloud',
            '--profile', 'ingress',
            'config', '--hash=*'
        ]);
        expect(hashes).toEqual({'mc-server': HASH_MC_NEW})
    })
})
