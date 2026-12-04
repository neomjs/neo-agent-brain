import {expect, test}                                            from '@playwright/test';
import Database                                                  from 'better-sqlite3';
import {spawn}                                                   from 'node:child_process';
import {createHash, createPrivateKey, generateKeyPairSync, sign} from 'node:crypto';
import fsSync                                                    from 'node:fs';
import fs                                                        from 'node:fs/promises';
import os                                                        from 'node:os';
import path                                                      from 'node:path';
import {fileURLToPath}                                           from 'node:url';

import {productionObservers} from '../../../../../../ai/scripts/setup/firstRun.mjs';
import {
    DEFAULT_PUBLICATION_ISSUER,
    PUBLICATION_SIGNER_CONTAINER_PATH,
    PUBLICATION_SIGNER_SECRET_NAME,
    buildBoundTrustBootDescriptor,
    buildReservationBootDescriptor,
    deriveEd25519Spki,
    expectedBoundHead,
    expectedReservationHead,
    inspectPrivateCustodyFile,
    provisionFamilyPublicationTrust,
    resolveOriginalProvisioningRun,
    verifyComposePublicationMounts,
    withProvisioningLock,
    writePrivateCustodyFile
} from '../../../../../../ai/services/fleet/familyPublicationProvisioning.mjs';
import {RECIPE_STEPS, RECIPE_VERSION, STEP_STATUSES, evaluateRecipe} from '../../../../../../ai/services/fleet/firstRunRecipe.mjs';
import {EFFECT_IDS, createHost, persistSetupRecord, recordConsent}   from '../../../../../../ai/services/fleet/hostEffects.mjs';
import {presets}                                                     from '../../../../../../ai/services/fleet/placementPresets.mjs';
import {createPlaneWitnessClient}                                    from '../../../../../../ai/services/fleet/planeWitnessClient.mjs';
import {
    inspectPreservedPublicationEnv,
    performEffects,
    provisionPublicationInSetup
} from '../../../../../../ai/services/fleet/setupOrchestration.mjs';
import {
    RECEIPT_OUTCOMES,
    RETIRE_REASONS,
    createSetupRecord,
    describeRecordProblem,
    findReceipt,
    retireCurrentProof,
    setupRecordPath,
    withClass9,
    withReceipt
} from '../../../../../../ai/services/fleet/setupRunRecord.mjs';
import {
    consumeIdentityPublicationBoot,
    readIdentityPublicationLineage,
    verifyIdentityPublicationInTransaction
} from '../../../../../../ai/services/memory-core/helpers/identityPublicationLineage.mjs';
import {fenceIdentityPublication} from '../../../../../../ai/services/memory-core/helpers/identityPublicationFence.mjs';
import {stringifyCanonicalJson}   from '../../../../../../ai/services/shared/canonicalJson.mjs';

const
    here             = path.dirname(fileURLToPath(import.meta.url)),
    brainRoot        = path.resolve(here, '../../../../../..'),
    configSourcePath = path.join(brainRoot, 'ai/configBase.mjs'),
    composeOverlay   = path.join(brainRoot, 'deploy/cloud/docker-compose.local-agent-os.yml'),
    RUN_A            = '0f1e2d3c-4b5a-4968-8777-6655443322aa',
    RUN_B            = '1a2b3c4d-5e6f-4789-9abc-def012345678',
    RUN_C            = '2b3c4d5e-6f7a-4890-abcd-ef0123456789',
    NOW              = Date.UTC(2026, 11, 4, 6, 0, 0),
    PAT              = 'ghp_FAKEPAT0123456789abcdefghijklmnopqrstuv',
    FORGE_CLI        = 'ai/scripts/fleet/forgeConnections.mjs',
    target           = {planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'},
    mcTarget         = {planeId: target.planeId, dataRoot: target.dataRoot},
    COLD             = new Error('connect ECONNREFUSED 127.0.0.1:3102');

/** @summary Creates an in-memory SQLite graph database matching Memory Core's Nodes/Edges schema. */
function openMcDatabase() {
    const db = new Database(':memory:');
    db.exec(`
        CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
        CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);
    `);
    return db;
}

/** @summary Parses KEY=VALUE lines from an env carrier string without mutating process.env. */
function parseEnvLines(envText) {
    const out = {};
    for (const rawLine of envText.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith('#')) continue;
        const eq = rawLine.indexOf('=');
        if (eq > 0) {
            out[rawLine.slice(0, eq)] = rawLine.slice(eq + 1);
        }
    }
    return out;
}

/** @summary Scripted forge-connection CLI answerer for local compose-up setup runs. */
function scriptedForge() {
    const declared = {authProvider: 'github', endpoint: 'https://api.github.com'};
    let   store    = null;

    return ([command, ...options]) => {
        if (command === 'init') {
            store = {binding: null};
            return {ok: true, applied: true, version: 1};
        }
        if (command === 'register') {
            store.binding = {connectionId: 'conn-1', authProvider: options[options.indexOf('--provider') + 1]};
            return {ok: true, connectionId: 'conn-1', applied: true};
        }
        return {ok: true, declared, declaredReason: null, state: store ? 'ok' : 'absent', reason: null, binding: store?.binding ?? null, tombstoned: false};
    };
}

/** @summary Signs a class-9 publication envelope using base64url PKCS8 DER private custody. */
function signPublicationEnvelope(privateKeyDerBase64Url, {issuer = DEFAULT_PUBLICATION_ISSUER, kid, audience = target.planeId, now = 1000} = {}) {
    const der     = Buffer.from(privateKeyDerBase64Url, 'base64url');
    const privKey = createPrivateKey({key: der, format: 'der', type: 'pkcs8'});
    const payload = Buffer.from(stringifyCanonicalJson({
        version  : 1,
        purpose  : 'identity-family-publication',
        audience,
        issuer,
        kid,
        issuedAt : now,
        expiresAt: now + 300000,
        operation: {kind: 'baseline', operationId: 'op-1'}
    }));
    const sig = sign(null, Buffer.concat([Buffer.from('neo.identity-family-publication.v1\0'), payload]), privKey);
    return `${payload.toString('base64url')}.${sig.toString('base64url')}`;
}

/** @summary Creates a disposable host setup environment backed by real filesystem + real SQLite MC. */
async function createSetupFixture({runId = RUN_A, preset = 'local-small', desktopWake = 'declined', withInitialRecord = true} = {}) {
    const
        root       = await fs.mkdtemp(path.join(os.tmpdir(), 'family-pub-prov-')),
        stateRoot  = path.join(root, 'state'),
        setupRoot  = path.join(stateRoot, 'setup'),
        homeDir    = path.join(root, 'home'),
        recordPath = setupRecordPath(setupRoot, runId),
        patPath    = path.join(root, 'operator', 'plane-pat'),
        db         = openMcDatabase(),
        forge      = scriptedForge(),
        calls      = [],
        composeLog = [],
        envLog     = [];

    let bootText = null;
    let tick     = 0;

    const layout = {
        homeDir,
        stateRoot,
        repoRoot        : brainRoot,
        nodeBin         : process.execPath,
        envFile         : path.join(stateRoot, 'config', 'local-agent-os.env'),
        secretsDir      : path.join(stateRoot, 'secrets'),
        composeDir      : path.join(brainRoot, 'deploy', 'cloud'),
        composeFiles    : ['docker-compose.yml', 'docker-compose.local-agent-os.yml'],
        composeProject  : 'neo-local-agent-os',
        wakeTemplatePath: path.join(brainRoot, 'deploy', 'host', 'com.neomjs.agent-os-wake.plist')
    };

    const mountedDir     = () => path.join(stateRoot, desktopWake === 'enabled' ? 'wake-receiver' : 'wake-receiver-disabled', 'records');
    let   lastMountedDir = null;

    const host = createHost({
        fsModule: fs,
        platform: () => 'darwin',
        uid     : () => typeof process.getuid === 'function' ? process.getuid() : 501,
        now     : () => NOW + (++tick * 1000),
        run     : async (command, args, options) => {
            calls.push({command, args, cwd: options?.cwd});

            if (command === 'docker' && args[0] === 'ps') {
                return {stdout: composeLog.length > 0 ? 'cid-mc-1\n' : '', stderr: ''};
            }
            if (command === 'docker' && args[0] === 'inspect') {
                return {stdout: JSON.stringify([{Destination: '/app/wake-receiver-records', Source: lastMountedDir ?? mountedDir()}]), stderr: ''};
            }
            if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                const
                    envFileIdx = args.indexOf('--env-file'),
                    envPath    = envFileIdx >= 0 ? args[envFileIdx + 1] : layout.envFile,
                    envText    = await fs.readFile(envPath, 'utf8'),
                    parsedEnv  = parseEnvLines(envText),
                    rawBoot    = parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT ?? null;

                bootText = rawBoot === 'null' ? null : rawBoot;
                if (parsedEnv.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR) {
                    lastMountedDir = parsedEnv.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR;
                }

                const diskSnapshot = await fs.readFile(recordPath, 'utf8').then(JSON.parse, () => null);
                let   mcWitness    = null;
                if (bootText !== null) {
                    mcWitness = consumeIdentityPublicationBoot(db, bootText, mcTarget);
                }

                envLog.push({envText, parsedEnv, bootText});
                composeLog.push({parsedEnv, bootText, mcWitness, diskSnapshot});
                return {stdout: '', stderr: ''};
            }
            if (args.includes(FORGE_CLI)) {
                return {stdout: JSON.stringify(forge(args.slice(args.indexOf(FORGE_CLI) + 1))), stderr: ''};
            }
            return {stdout: '', stderr: ''};
        }
    });

    await fs.mkdir(path.dirname(patPath), {recursive: true});
    await fs.writeFile(patPath, `${PAT}\n`, {mode: 0o600});
    await fs.mkdir(setupRoot, {recursive: true, mode: 0o700});

    let record = createSetupRecord({runId, target, recipeVersion: RECIPE_VERSION, now: host.now});
    if (withInitialRecord) {
        await persistSetupRecord(recordPath, record, host);
        record = (await recordConsent({stepId: 'preset', answer: preset, record, recordPath, host})).record;
        record = (await recordConsent({stepId: 'plane-credential', answer: patPath, record, recordPath, host})).record;
        record = (await recordConsent({stepId: 'desktop-wake', answer: desktopWake, record, recordPath, host})).record;
    }

    const evaluateHost = currentRecord => evaluateRecipe({
        target,
        record   : currentRecord,
        presets,
        now      : host.now,
        observers: {
            ...productionObservers({
                layout,
                host,
                probe: async () => ({
                    host        : {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'},
                    guest       : null,
                    observed    : {},
                    runningPlane: composeLog.length > 0 ? {project: layout.composeProject} : null
                }),
                healthcheck: async () => {
                    if (composeLog.length === 0) throw COLD;
                    return {plane: {id: target.planeId, dataRoot: target.dataRoot}, status: 'healthy'};
                },
                validate: async ({preset: chosenPreset}) => ({
                    provider : {ok: true, model: 'm'},
                    embedding: {ok: true, dimension: chosenPreset.vectorDimension}
                })
            })
        }
    });

    const planeClientFactory = ({endpoint, credential}) => {
        let written = null;
        return {
            endpoint,
            credential,
            addMemory  : async content => { written = content.prompt; return {id: 'mem-1', sessionId: 's', timestamp: 't'}; },
            recentTurns: async () => ({count: 1, turns: [{id: 'mem-1', prompt: written}], nextCursor: null}),
            recall     : async () => ({count: 1, results: [{id: 'mem-1', prompt: written}]}),
            close      : async () => {}
        };
    };

    const readLineage = () => readIdentityPublicationLineage(db, bootText, mcTarget);

    const cleanup = async () => {
        db.close();
        await fs.chmod(layout.secretsDir, 0o700).catch(() => {});
        const custodyPath = path.join(layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
        await fs.chmod(custodyPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true});
    };

    return {
        root,
        stateRoot,
        setupRoot,
        homeDir,
        recordPath,
        patPath,
        db,
        layout,
        host,
        record,
        calls,
        composeLog,
        envLog,
        evaluateHost,
        planeClientFactory,
        readLineage,
        getBootText: () => bootText,
        setBootText: next => { bootText = next; },
        cleanup
    };
}

/** @summary Mints a deterministic-friendly or fresh Ed25519 PKCS8 base64url private key. */
function mintEd25519Base64Url() {
    const {privateKey} = generateKeyPairSync('ed25519');
    return privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
}

test.describe('familyPublicationProvisioning (AC-1, AC-2, AC-3)', () => {
    test('AC-1: fresh install provisions verifier-first in one resumable update, persists dispatch-before-mint, enforces 0o700/0o600 custody, and verifies consumed agreement in real SQLite', async () => {
        const fixture = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reports     = [];
            let mintCalls     = 0;
            let diskAtMint    = null;
            let custodyAtMint = null;

            const record = await performEffects({
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(fixture.record),
                evaluate         : fixture.evaluateHost,
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : fixture.readLineage,
                    mintAttemptId  : () => 'attempt-fresh-1',
                    mintKid        : () => 'gen-fresh-1',
                    generateKeyPair: () => {
                        mintCalls++;
                        diskAtMint    = JSON.parse(fsSync.readFileSync(fixture.recordPath, 'utf8'));
                        custodyAtMint = fsSync.existsSync(custodyPath);
                        return mintEd25519Base64Url();
                    }
                }
            });

            expect(reports).toEqual([]);
            expect(mintCalls).toBe(1);
            expect(custodyAtMint).toBe(false);

            // Dispatch-before-mint persisted before generateKeyPair() executed
            expect(diskAtMint.class9.current.reserve.outcome).toBe('witnessed');
            expect(diskAtMint.class9.current.generate.outcome).toBe('dispatched');
            expect(diskAtMint.class9.current.generate.custodyPath).toBe(custodyPath);

            // Three compose-ups: initial plane boot -> phase-1 reserve -> phase-2 bind
            expect(fixture.composeLog).toHaveLength(3);

            const [initialUp, phase1Up, phase2Up] = fixture.composeLog;
            expect(initialUp.bootText).toBeNull();
            expect(initialUp.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBeUndefined();
            expect(initialUp.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBeUndefined();

            // Phase 1: ONLY NEO_IDENTITY_PUBLICATION_BOOT (trust: null), reserve persisted BEFORE compose-up
            expect(phase1Up.diskSnapshot.class9.current.reserve.outcome).toBe('dispatched');
            expect(phase1Up.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBeDefined();
            expect(phase1Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBeUndefined();
            expect(phase1Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBeUndefined();
            expect(JSON.parse(phase1Up.bootText)).toEqual({
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                reservation: {attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A},
                target     : {dataRoot: target.dataRoot, planeId: target.planeId},
                trust      : null,
                version    : 1
            });
            expect(phase1Up.mcWitness.state).toBe('reserved');
            expect(phase1Up.mcWitness.fingerprint).toBeNull();

            // Custody file permissions and canonical JSON schema on disk
            const
                dirStat  = await fs.lstat(fixture.layout.secretsDir),
                fileStat = await fs.lstat(custodyPath),
                rawCust  = await fs.readFile(custodyPath, 'utf8'),
                custJson = JSON.parse(rawCust);

            expect(dirStat.mode & 0o777).toBe(0o700);
            expect(fileStat.mode & 0o777).toBe(0o600);
            expect(Object.keys(custJson).sort()).toEqual(['issuer', 'kid', 'privateKey', 'target', 'version']);
            expect(custJson).toMatchObject({
                version: 1,
                target : {dataRoot: target.dataRoot, planeId: target.planeId},
                issuer : DEFAULT_PUBLICATION_ISSUER,
                kid    : 'gen-fresh-1'
            });
            expect(rawCust.trimEnd()).toBe(stringifyCanonicalJson(custJson));

            const derived = deriveEd25519Spki(custJson.privateKey);
            expect(derived).not.toBeNull();

            // Phase 2: bound trust + signer mount coordinates -> MC transitions reserved -> bound
            expect(phase2Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(custodyPath);
            expect(phase2Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
            expect(JSON.parse(phase2Up.bootText)).toEqual({
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                reservation: {attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A},
                target     : {dataRoot: target.dataRoot, planeId: target.planeId},
                trust      : [{kid: 'gen-fresh-1', publicKey: derived.publicKey}],
                version    : 1
            });
            expect(phase2Up.mcWitness).toMatchObject({
                state      : 'bound',
                fingerprint: derived.fingerprint,
                head       : expectedBoundHead({
                    target     : mcTarget,
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    attemptId  : 'attempt-fresh-1',
                    kid        : 'gen-fresh-1',
                    originRunId: RUN_A,
                    fingerprint: derived.fingerprint
                })
            });

            // Setup record on disk is secret-free and marks consumed + verify accepted
            const finalRecordRaw = await fs.readFile(fixture.recordPath, 'utf8');
            expect(finalRecordRaw).not.toContain('privateKey');
            expect(finalRecordRaw).not.toContain(custJson.privateKey);
            expect(record.class9.current.consume).toMatchObject({
                outcome             : 'consumed',
                witnessedFingerprint: derived.fingerprint,
                witnessedHead       : phase2Up.mcWitness.head
            });
            expect(findReceipt(record, EFFECT_IDS.verify).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            // End-to-end delivery signature check inside MC SQLite transaction
            const envelope = signPublicationEnvelope(custJson.privateKey, {kid: 'gen-fresh-1'});
            const verified = fixture.db.transaction(() =>
                verifyIdentityPublicationInTransaction(fixture.db, fixture.getBootText(), mcTarget, envelope, 1000)
            ).immediate();
            expect(verified.authenticated).toBe(true);
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-1: first ordinary upgrade on pre-existing accepted plane provisions class9 in one update and preserves class9 across archived receipt replacements', async () => {
        const fixture = await createSetupFixture();
        try {
            // Run an initial install WITHOUT publication (simulates pre-class9 plane)
            let record = await performEffects({
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(fixture.record),
                evaluate         : fixture.evaluateHost,
                report           : () => {},
                configSourcePath,
                createPlaneClient: null
            });

            expect(record.class9).toBeUndefined();
            expect(findReceipt(record, EFFECT_IDS.writeEnv).outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(findReceipt(record, EFFECT_IDS.composeUp).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const preUpgradeEvaluation = await fixture.evaluateHost(record);
            expect(preUpgradeEvaluation.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.ok);
            expect(preUpgradeEvaluation.steps.find(s => s.id === EFFECT_IDS.composeUp).status).toBe(STEP_STATUSES.ok);

            let   mintCalls = 0;
            const reports   = [];
            record = await performEffects({
                record           : record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : preUpgradeEvaluation,
                evaluate         : fixture.evaluateHost,
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : fixture.readLineage,
                    mintAttemptId  : () => 'attempt-upgrade-1',
                    mintKid        : () => 'gen-upgrade-1',
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(reports).toEqual([]);
            expect(mintCalls).toBe(1);
            expect(record.class9.current.consume.outcome).toBe('consumed');
            expect(record.history.some(entry => entry.effectId === EFFECT_IDS.writeEnv)).toBe(true);
            expect(record.history.some(entry => entry.effectId === EFFECT_IDS.composeUp)).toBe(true);
            expect(findReceipt(record, EFFECT_IDS.verify).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            // Subsequent ordinary update AFTER bound (switching local-small -> local-full) preserves bound trust and never re-mints
            const boundEnvBefore  = await fs.readFile(fixture.layout.envFile, 'utf8');
            const boundBootBefore = parseEnvLines(boundEnvBefore).NEO_IDENTITY_PUBLICATION_BOOT;
            const boundSignerHost = parseEnvLines(boundEnvBefore).NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE;
            const boundHeadBefore = record.class9.current.consume.witnessedHead;

            record = (await recordConsent({stepId: 'preset', answer: 'local-full', record, recordPath: fixture.recordPath, host: fixture.host})).record;
            const afterConsentEval = await fixture.evaluateHost(record);
            expect(afterConsentEval.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.pending);

            const updated = await performEffects({
                record           : record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : afterConsentEval,
                evaluate         : fixture.evaluateHost,
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : fixture.readLineage,
                    generateKeyPair: () => { throw new Error('must never mint replacement key after bound'); }
                }
            });

            expect(reports).toEqual([]);
            const afterEnv = parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8'));
            expect(afterEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBootBefore);
            expect(afterEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(boundSignerHost);
            expect(afterEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
            expect(JSON.parse(afterEnv.NEO_IDENTITY_PUBLICATION_BOOT).trust).not.toBeNull();
            expect(updated.class9.current.consume.witnessedHead).toBe(boundHeadBefore);
            expect((await fixture.readLineage()).state).toBe('bound');

            // Brand-new update run ID (fresh recordB with no class9) changing desktop-wake triggers real write-env + compose-up
            // and MUST preserve bound trust on disk without clearing it during write-env/compose-up
            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            let   recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            recordB        = (await recordConsent({stepId: 'preset', answer: 'local-full', record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB        = (await recordConsent({stepId: 'plane-credential', answer: fixture.patPath, record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB        = (await recordConsent({stepId: 'desktop-wake', answer: 'enabled', record: recordB, recordPath: runBPath, host: fixture.host})).record;

            const composeCountBeforeRunB = fixture.composeLog.length;

            const reportsB = [];
            const evalB    = await fixture.evaluateHost(recordB);
            expect(evalB.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.pending);
            await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : evalB,
                evaluate         : fixture.evaluateHost,
                effectIds        : [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp],
                report           : msg => reportsB.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : fixture.readLineage,
                    generateKeyPair: () => { throw new Error('new update run must never mint replacement key after bound'); }
                }
            });

            expect(reportsB).toEqual([]);
            const runBComposes = fixture.composeLog.slice(composeCountBeforeRunB);
            expect(runBComposes.length).toBeGreaterThan(0);
            for (const entry of runBComposes) {
                expect(entry.bootText).toBe(boundBootBefore);
                expect(entry.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(boundSignerHost);
                expect(entry.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
            }
            const afterRunBEnv = parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8'));
            expect(afterRunBEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBootBefore);
            expect(afterRunBEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(boundSignerHost);
            expect(afterRunBEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-2: resumes interrupted phase-1 reserve before MC consumes using same attemptId/kid/originRunId', async () => {
        const fixture = await createSetupFixture();
        try {
            const attemptId = 'attempt-int-reserve';
            const kid       = 'gen-int-reserve';
            const parked    = withClass9(fixture.record, {
                current: {
                    attemptId,
                    consume    : null,
                    generate   : null,
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : expectedReservationHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId, kid, originRunId: RUN_A}),
                        outcome             : 'dispatched',
                        witnessedAt         : null,
                        witnessedHead       : null
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixture.recordPath, parked, fixture.host);

            let   mintCalls = 0;
            const result    = await provisionPublicationInSetup({
                setupRoot      : fixture.setupRoot,
                record         : parked,
                recordPath     : fixture.recordPath,
                host           : fixture.host,
                layout         : fixture.layout,
                target,
                readLineage    : fixture.readLineage,
                mintAttemptId  : () => 'must-not-replace-attempt',
                mintKid        : () => 'must-not-replace-kid',
                generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
            });

            expect(result.state).toBe('bound');
            expect(result.attemptId).toBe(attemptId);
            expect(result.kid).toBe(kid);
            expect(result.originRunId).toBe(RUN_A);
            expect(mintCalls).toBe(1);
            expect(result.record.class9.current.consume.outcome).toBe('consumed');
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-2: recovers lost reserve ack under a brand-new runId (RUN_B !== originRunId) via originRecord without opening a new reservation', async () => {
        const fixture = await createSetupFixture();
        try {
            const attemptId   = 'attempt-lost-ack';
            const kid         = 'gen-lost-ack';
            const reserveBoot = buildReservationBootDescriptor({
                attemptId,
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                kid,
                originRunId: RUN_A,
                target     : mcTarget
            });

            // MC committed reservation, but origin host record still shows reserve: 'dispatched' (lost reply)
            const reservedWitness = consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            expect(reservedWitness.state).toBe('reserved');
            fixture.setBootText(reserveBoot);

            const originRecord = withClass9(fixture.record, {
                current: {
                    attemptId,
                    consume    : null,
                    generate   : null,
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : reservedWitness.head,
                        outcome             : 'dispatched',
                        witnessedAt         : null,
                        witnessedHead       : null
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixture.recordPath, originRecord, fixture.host);

            // Brand-new runId RUN_B with an empty recordB (no class9)
            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            let   recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(runBPath, recordB, fixture.host);
            recordB = (await recordConsent({stepId: 'preset', answer: 'local-small', record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB = (await recordConsent({stepId: 'plane-credential', answer: fixture.patPath, record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB = (await recordConsent({stepId: 'desktop-wake', answer: 'declined', record: recordB, recordPath: runBPath, host: fixture.host})).record;

            let   mintCalls = 0;
            const result    = await provisionPublicationInSetup({
                setupRoot      : fixture.setupRoot,
                record         : recordB,
                recordPath     : runBPath,
                host           : fixture.host,
                layout         : fixture.layout,
                target,
                readLineage    : fixture.readLineage,
                mintAttemptId  : () => 'must-not-open-new-attempt',
                mintKid        : () => 'must-not-open-new-kid',
                generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
            });

            expect(result.state).toBe('bound');
            expect(result.attemptId).toBe(attemptId);
            expect(result.kid).toBe(kid);
            expect(result.originRunId).toBe(RUN_A);
            expect(mintCalls).toBe(1);

            // Authoritative class9 lives on RUN_A's originRecord, not recordB
            const persistedOrigin = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
            expect(persistedOrigin.class9.current.reserve.outcome).toBe('witnessed');
            expect(persistedOrigin.class9.current.consume.outcome).toBe('consumed');
            const persistedB = JSON.parse(await fs.readFile(runBPath, 'utf8'));
            expect(persistedB.class9).toBeUndefined();
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-2: interruption after generate dispatch BEFORE custody lands refuses custody-missing and NEVER mints a replacement (same-effect history & new runId)', async () => {
        const fixture = await createSetupFixture();
        try {
            const attemptId   = 'attempt-gen-dispatch';
            const kid         = 'gen-gen-dispatch';
            const custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            const reserveBoot = buildReservationBootDescriptor({
                attemptId,
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                kid,
                originRunId: RUN_A,
                target     : mcTarget
            });
            const reserved = consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);

            // Seed same-effect replaced receipts in record.history alongside class9.generate dispatchedAt
            let originRecord = withReceipt(fixture.record, {
                effectId   : EFFECT_IDS.writeEnv,
                outcome    : RECEIPT_OUTCOMES.accepted,
                inputDigest: 'env-1',
                acceptedAt : '2026-12-04T06:00:00.000Z',
                digest     : 'd1',
                references : [fixture.layout.envFile]
            });
            originRecord = {
                ...originRecord,
                history: [{
                    retiredAt    : '2026-12-04T06:00:01.000Z',
                    reason       : RETIRE_REASONS.inputChanged,
                    recipeVersion: RECIPE_VERSION,
                    target       : originRecord.target,
                    effectId     : EFFECT_IDS.writeEnv,
                    receipt      : {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.accepted, inputDigest: 'env-0', acceptedAt: '2026-12-04T05:59:00.000Z'}
                }]
            };
            originRecord = withClass9(originRecord, {
                current: {
                    attemptId,
                    consume : null,
                    generate: {
                        custodyPath,
                        dispatchedAt: '2026-12-04T06:00:05.000Z',
                        failureCode : null,
                        fingerprint : null,
                        outcome     : 'dispatched',
                        publicKey   : null,
                        stagedAt    : null
                    },
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : reserved.head,
                        outcome             : 'witnessed',
                        witnessedAt         : '2026-12-04T06:00:02.000Z',
                        witnessedHead       : reserved.head
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixture.recordPath, originRecord, fixture.host);

            // Same-run resume refuses custody-missing without minting
            let   mintCalls  = 0;
            const sameRunRes = await provisionPublicationInSetup({
                setupRoot      : fixture.setupRoot,
                record         : originRecord,
                recordPath     : fixture.recordPath,
                host           : fixture.host,
                layout         : fixture.layout,
                target,
                readLineage    : fixture.readLineage,
                generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
            });
            expect(sameRunRes).toMatchObject({state: 'refused', code: 'custody-missing', originRunId: RUN_A});
            expect(mintCalls).toBe(0);

            // New-runId resume also refuses custody-missing without minting
            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            const recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(runBPath, recordB, fixture.host);

            const newRunRes = await provisionPublicationInSetup({
                setupRoot      : fixture.setupRoot,
                record         : recordB,
                recordPath     : runBPath,
                host           : fixture.host,
                layout         : fixture.layout,
                target,
                readLineage    : fixture.readLineage,
                generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
            });
            expect(newRunRes).toMatchObject({state: 'refused', code: 'custody-missing', originRunId: RUN_A});
            expect(mintCalls).toBe(0);

            // Replaced receipt history and dispatchedAt stayed intact
            const persistedOrigin = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
            expect(persistedOrigin.history).toHaveLength(1);
            expect(persistedOrigin.class9.current.generate.dispatchedAt).toBe('2026-12-04T06:00:05.000Z');
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-2: interruption after custody lands BEFORE staged, after staged BEFORE MC bind, and after MC bind BEFORE consumed ack all recover under RUN_B without re-minting', async () => {
        // Sub-case A: custody file landed on disk before generate.outcome = 'staged' persisted
        const fixtureA = await createSetupFixture();
        try {
            const attemptId   = 'attempt-custody-landed';
            const kid         = 'gen-custody-landed';
            const custodyPath = path.join(fixtureA.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            const reserveBoot = buildReservationBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId: RUN_A, target: mcTarget});
            const reserved    = consumeIdentityPublicationBoot(fixtureA.db, reserveBoot, mcTarget);
            fixtureA.setBootText(reserveBoot);

            const custody = writePrivateCustodyFile({
                filePath              : custodyPath,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid,
                privateKeyDerBase64Url: mintEd25519Base64Url()
            });

            const originA = withClass9(fixtureA.record, {
                current: {
                    attemptId,
                    consume : null,
                    generate: {
                        custodyPath,
                        dispatchedAt: '2026-12-04T06:00:05.000Z',
                        failureCode : null,
                        fingerprint : null,
                        outcome     : 'dispatched',
                        publicKey   : null,
                        stagedAt    : null
                    },
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : reserved.head,
                        outcome             : 'witnessed',
                        witnessedAt         : '2026-12-04T06:00:02.000Z',
                        witnessedHead       : reserved.head
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixtureA.recordPath, originA, fixtureA.host);

            const runBPath = setupRecordPath(fixtureA.setupRoot, RUN_B);
            let   recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixtureA.host.now});
            recordB        = (await recordConsent({stepId: 'preset', answer: 'local-small', record: recordB, recordPath: runBPath, host: fixtureA.host})).record;
            recordB        = (await recordConsent({stepId: 'plane-credential', answer: fixtureA.patPath, record: recordB, recordPath: runBPath, host: fixtureA.host})).record;
            recordB        = (await recordConsent({stepId: 'desktop-wake', answer: 'declined', record: recordB, recordPath: runBPath, host: fixtureA.host})).record;

            const resA = await provisionPublicationInSetup({
                setupRoot      : fixtureA.setupRoot,
                record         : recordB,
                recordPath     : runBPath,
                host           : fixtureA.host,
                layout         : fixtureA.layout,
                target,
                readLineage    : fixtureA.readLineage,
                generateKeyPair: () => { throw new Error('must not re-mint when custody already landed'); }
            });
            expect(resA).toMatchObject({state: 'bound', fingerprint: custody.fingerprint, kid, originRunId: RUN_A});
            const persistedOriginA = JSON.parse(await fs.readFile(fixtureA.recordPath, 'utf8'));
            expect(persistedOriginA.class9.current.generate.outcome).toBe('staged');
            expect(persistedOriginA.class9.current.generate.fingerprint).toBe(custody.fingerprint);
            expect(persistedOriginA.class9.current.consume.outcome).toBe('consumed');
        } finally {
            await fixtureA.cleanup();
        }

        // Sub-case B: generate staged + consume dispatched BEFORE MC consumes trust
        const fixtureB = await createSetupFixture();
        try {
            const attemptId   = 'attempt-consume-dispatched';
            const kid         = 'gen-consume-dispatched';
            const custodyPath = path.join(fixtureB.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            const reserveBoot = buildReservationBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId: RUN_A, target: mcTarget});
            const reserved    = consumeIdentityPublicationBoot(fixtureB.db, reserveBoot, mcTarget);
            fixtureB.setBootText(reserveBoot);

            const custody = writePrivateCustodyFile({
                filePath              : custodyPath,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid,
                privateKeyDerBase64Url: mintEd25519Base64Url()
            });

            const boundHead = expectedBoundHead({
                target     : mcTarget,
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                attemptId,
                kid,
                originRunId: RUN_A,
                fingerprint: custody.fingerprint
            });
            const originB = withClass9(fixtureB.record, {
                current: {
                    attemptId,
                    consume    : {
                        consumedAt          : null,
                        dispatchedAt        : '2026-12-04T06:00:08.000Z',
                        expectedPreviousHead: reserved.head,
                        failureCode         : null,
                        intendedNextHead    : boundHead,
                        outcome             : 'dispatched',
                        witnessedFingerprint: null,
                        witnessedHead       : null
                    },
                    generate   : {
                        custodyPath,
                        dispatchedAt: '2026-12-04T06:00:05.000Z',
                        failureCode : null,
                        fingerprint : custody.fingerprint,
                        outcome     : 'staged',
                        publicKey   : custody.publicKey,
                        stagedAt    : '2026-12-04T06:00:06.000Z'
                    },
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : reserved.head,
                        outcome             : 'witnessed',
                        witnessedAt         : '2026-12-04T06:00:02.000Z',
                        witnessedHead       : reserved.head
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixtureB.recordPath, originB, fixtureB.host);

            const runBPath = setupRecordPath(fixtureB.setupRoot, RUN_B);
            let   recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixtureB.host.now});
            recordB        = (await recordConsent({stepId: 'preset', answer: 'local-small', record: recordB, recordPath: runBPath, host: fixtureB.host})).record;
            recordB        = (await recordConsent({stepId: 'plane-credential', answer: fixtureB.patPath, record: recordB, recordPath: runBPath, host: fixtureB.host})).record;
            recordB        = (await recordConsent({stepId: 'desktop-wake', answer: 'declined', record: recordB, recordPath: runBPath, host: fixtureB.host})).record;

            const resB = await provisionPublicationInSetup({
                setupRoot      : fixtureB.setupRoot,
                record         : recordB,
                recordPath     : runBPath,
                host           : fixtureB.host,
                layout         : fixtureB.layout,
                target,
                readLineage    : fixtureB.readLineage,
                generateKeyPair: () => { throw new Error('must not re-mint when generate staged'); }
            });
            expect(resB).toMatchObject({state: 'bound', fingerprint: custody.fingerprint, head: boundHead, originRunId: RUN_A});
            const persistedOriginB = JSON.parse(await fs.readFile(fixtureB.recordPath, 'utf8'));
            expect(persistedOriginB.class9.current.consume.outcome).toBe('consumed');
        } finally {
            await fixtureB.cleanup();
        }

        // Sub-case C: MC already bound BEFORE host records consumed ack (lost ack under new runId)
        const fixtureC = await createSetupFixture();
        try {
            const attemptId   = 'attempt-lost-consume-ack';
            const kid         = 'gen-lost-consume-ack';
            const custodyPath = path.join(fixtureC.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            const reserveBoot = buildReservationBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId: RUN_A, target: mcTarget});
            const reserved    = consumeIdentityPublicationBoot(fixtureC.db, reserveBoot, mcTarget);
            const custody     = writePrivateCustodyFile({
                filePath              : custodyPath,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid,
                privateKeyDerBase64Url: mintEd25519Base64Url()
            });
            const boundBoot = buildBoundTrustBootDescriptor({
                attemptId,
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                kid,
                originRunId: RUN_A,
                publicKey  : custody.publicKey,
                target     : mcTarget
            });
            const boundWitness = consumeIdentityPublicationBoot(fixtureC.db, boundBoot, mcTarget);
            expect(boundWitness.state).toBe('bound');
            fixtureC.setBootText(boundBoot);

            const originC = withClass9(fixtureC.record, {
                current: {
                    attemptId,
                    consume    : {
                        consumedAt          : null,
                        dispatchedAt        : '2026-12-04T06:00:08.000Z',
                        expectedPreviousHead: reserved.head,
                        failureCode         : null,
                        intendedNextHead    : boundWitness.head,
                        outcome             : 'dispatched',
                        witnessedFingerprint: null,
                        witnessedHead       : null
                    },
                    generate   : {
                        custodyPath,
                        dispatchedAt: '2026-12-04T06:00:05.000Z',
                        failureCode : null,
                        fingerprint : custody.fingerprint,
                        outcome     : 'staged',
                        publicKey   : custody.publicKey,
                        stagedAt    : '2026-12-04T06:00:06.000Z'
                    },
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : reserved.head,
                        outcome             : 'witnessed',
                        witnessedAt         : '2026-12-04T06:00:02.000Z',
                        witnessedHead       : reserved.head
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixtureC.recordPath, originC, fixtureC.host);

            const runBPath = setupRecordPath(fixtureC.setupRoot, RUN_B);
            let   recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixtureC.host.now});
            recordB        = (await recordConsent({stepId: 'preset', answer: 'local-small', record: recordB, recordPath: runBPath, host: fixtureC.host})).record;
            recordB        = (await recordConsent({stepId: 'plane-credential', answer: fixtureC.patPath, record: recordB, recordPath: runBPath, host: fixtureC.host})).record;
            recordB        = (await recordConsent({stepId: 'desktop-wake', answer: 'declined', record: recordB, recordPath: runBPath, host: fixtureC.host})).record;

            const resC = await provisionPublicationInSetup({
                setupRoot      : fixtureC.setupRoot,
                record         : recordB,
                recordPath     : runBPath,
                host           : fixtureC.host,
                layout         : fixtureC.layout,
                target,
                readLineage    : fixtureC.readLineage,
                generateKeyPair: () => { throw new Error('must not re-mint on lost consume ack'); }
            });
            expect(resC).toMatchObject({
                state      : 'bound',
                reconciled : true,
                fingerprint: custody.fingerprint,
                head       : boundWitness.head,
                originRunId: RUN_A
            });
            const persistedOriginC = JSON.parse(await fs.readFile(fixtureC.recordPath, 'utf8'));
            expect(persistedOriginC.class9.current.consume.outcome).toBe('consumed');
            expect(persistedOriginC.class9.current.consume.witnessedHead).toBe(boundWitness.head);
            // Env carrier was synced cleanly without clearing bound trust
            const syncedEnv = parseEnvLines(await fs.readFile(fixtureC.layout.envFile, 'utf8'));
            expect(syncedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBoot);
            expect(syncedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(custodyPath);
        } finally {
            await fixtureC.cleanup();
        }
    });

    test('AC-2: retireCurrentProof moves class9.current into readable class9.retired, and resuming against retired generation refuses generation-retired without minting', async () => {
        const fixture = await createSetupFixture();
        try {
            const record = await performEffects({
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(fixture.record),
                evaluate         : fixture.evaluateHost,
                report           : () => {},
                configSourcePath,
                createPlaneClient: null,
                publication      : {
                    setupRoot    : fixture.setupRoot,
                    readLineage  : fixture.readLineage,
                    mintAttemptId: () => 'attempt-retire-1',
                    mintKid      : () => 'gen-retire-1'
                }
            });

            const retired = retireCurrentProof(record, {
                target,
                recipeVersion: RECIPE_VERSION + 1,
                reason       : RETIRE_REASONS.versionChanged,
                now          : fixture.host.now
            });

            expect(retired.class9.current).toBeNull();
            expect(retired.class9.retired).toHaveLength(1);
            expect(retired.class9.retired[0]).toMatchObject({
                attemptId            : 'attempt-retire-1',
                kid                  : 'gen-retire-1',
                originRunId          : RUN_A,
                previousRecipeVersion: RECIPE_VERSION,
                retiredReason        : RETIRE_REASONS.versionChanged
            });
            expect(record.class9.current.attemptId).toBe('attempt-retire-1');

            // Persist retired origin record and resume under RUN_B against live MC lineage
            await persistSetupRecord(fixture.recordPath, retired, fixture.host);
            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            const recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(runBPath, recordB, fixture.host);

            const res = await provisionFamilyPublicationTrust({
                setupRoot        : fixture.setupRoot,
                record           : recordB,
                recordPath       : runBPath,
                target,
                secretsDir       : fixture.layout.secretsDir,
                host             : fixture.host,
                readLineage      : fixture.readLineage,
                applyVerifierBoot: async () => { throw new Error('must not apply boot for retired generation'); },
                generateKeyPair  : () => { throw new Error('must not mint for retired generation'); }
            });

            expect(res).toMatchObject({
                state      : 'refused',
                code       : 'generation-retired',
                attemptId  : 'attempt-retire-1',
                originRunId: RUN_A
            });
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-3: fail-closed target, input, originRunId, missing/unreadable origin record refusals with zero writes and zero mints', async () => {
        const fixture = await createSetupFixture();
        try {
            const noMint   = () => { throw new Error('must never mint on refusal'); };
            const noBoot   = async () => { throw new Error('must never apply boot on refusal'); };
            const baseArgs = {
                setupRoot        : fixture.setupRoot,
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                secretsDir       : fixture.layout.secretsDir,
                host             : fixture.host,
                readLineage      : fixture.readLineage,
                applyVerifierBoot: noBoot,
                generateKeyPair  : noMint
            };

            // Wrong planeId & same planeId over different dataRoot
            expect(await provisionFamilyPublicationTrust({...baseArgs, target: {...target, planeId: 'plane-b'}}))
                .toMatchObject({state: 'refused', code: 'target-mismatch'});
            expect(await provisionFamilyPublicationTrust({...baseArgs, target: {...target, dataRoot: '/srv/other-root'}}))
                .toMatchObject({state: 'refused', code: 'target-mismatch'});

            // Invalid setupRoot / secretsDir / runId / issuer
            expect(await provisionFamilyPublicationTrust({...baseArgs, target, setupRoot: 'relative/setup'}))
                .toMatchObject({state: 'refused', code: 'provisioning-input-invalid'});
            expect(await provisionFamilyPublicationTrust({...baseArgs, target, secretsDir: 'relative/secrets'}))
                .toMatchObject({state: 'refused', code: 'provisioning-input-invalid'});
            expect(await provisionFamilyPublicationTrust({...baseArgs, target, issuer: ' bad-issuer'}))
                .toMatchObject({state: 'refused', code: 'provisioning-input-invalid'});
            expect(await provisionFamilyPublicationTrust({...baseArgs, target, record: {...fixture.record, runId: 'not-a-uuid'}}))
                .toMatchObject({state: 'refused', code: 'provisioning-input-invalid'});

            // Unprovisioned MC while record already has generate !== null refuses generation-lineage-missing without minting
            const staleGenRecord = withClass9(fixture.record, {
                current: {
                    attemptId  : 'attempt-stale-gen',
                    consume    : null,
                    generate   : {outcome: 'staged', custodyPath: path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME)},
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid        : 'gen-stale-gen',
                    originRunId: RUN_A,
                    reserve    : {outcome: 'witnessed'},
                    target     : mcTarget
                },
                retired: []
            });
            expect(await provisionFamilyPublicationTrust({...baseArgs, target, record: staleGenRecord}))
                .toMatchObject({state: 'refused', code: 'generation-lineage-missing', attemptId: 'attempt-stale-gen', originRunId: RUN_A});

            // Invalid originRunId in resolveOriginalProvisioningRun
            expect(await resolveOriginalProvisioningRun({
                setupRoot        : fixture.setupRoot,
                currentRecord    : fixture.record,
                currentRecordPath: fixture.recordPath,
                planeLineage     : {reservation: {originRunId: 'not-a-uuid'}},
                target,
                fsModule         : fs
            })).toMatchObject({state: 'refused', code: 'origin-run-invalid', originRunId: 'not-a-uuid'});

            // Lost original record (ENOENT) and corrupt original record under new runId
            const attemptId   = 'attempt-missing-origin';
            const kid         = 'gen-missing-origin';
            const reserveBoot = buildReservationBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId: RUN_A, target: mcTarget});
            consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);

            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            const recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(runBPath, recordB, fixture.host);

            await fs.rm(fixture.recordPath);
            expect(await provisionFamilyPublicationTrust({
                ...baseArgs,
                record    : recordB,
                recordPath: runBPath,
                target
            })).toMatchObject({state: 'refused', code: 'origin-record-missing', originRunId: RUN_A});

            await fs.writeFile(fixture.recordPath, '{not valid json', {mode: 0o600});
            expect(await provisionFamilyPublicationTrust({
                ...baseArgs,
                record    : recordB,
                recordPath: runBPath,
                target
            })).toMatchObject({state: 'refused', code: 'origin-record-unreadable', originRunId: RUN_A});

            // Original record bound to another target
            const foreignRecord = createSetupRecord({runId: RUN_A, target: {planeId: 'plane-other', dataRoot: '/srv/other'}, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(fixture.recordPath, foreignRecord, fixture.host);
            expect(await provisionFamilyPublicationTrust({
                ...baseArgs,
                record    : recordB,
                recordPath: runBPath,
                target
            })).toMatchObject({state: 'refused', code: 'origin-record-target-mismatch', originRunId: RUN_A});
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-3: private custody fail-closed checks (missing, corrupt, wrong target/issuer/kid/fingerprint, exposed 0o644/0o755 modes, symlink)', async () => {
        const fixture = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                kid         = 'gen-custody-1',
                privKey     = mintEd25519Base64Url(),
                otherPriv   = mintEd25519Base64Url(),
                otherSpki   = deriveEd25519Spki(otherPriv);

            // Missing before write
            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : kid
            })).toMatchObject({state: 'missing', code: 'custody-missing'});

            const valid = writePrivateCustodyFile({
                filePath              : custodyPath,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid,
                privateKeyDerBase64Url: privKey
            });
            expect(valid.state).toBe('valid');

            // Fingerprint mismatch against valid pair
            expect(inspectPrivateCustodyFile({
                filePath           : custodyPath,
                expectedTarget     : mcTarget,
                expectedIssuer     : DEFAULT_PUBLICATION_ISSUER,
                expectedKid        : kid,
                expectedFingerprint: otherSpki.fingerprint
            })).toMatchObject({state: 'mismatch', code: 'custody-fingerprint-mismatch'});

            // Target / issuer / kid mismatches
            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: {planeId: 'plane-b', dataRoot: target.dataRoot},
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : kid
            })).toMatchObject({state: 'mismatch', code: 'custody-target-mismatch'});

            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: 'other-issuer',
                expectedKid   : kid
            })).toMatchObject({state: 'mismatch', code: 'custody-issuer-mismatch'});

            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : 'gen-other'
            })).toMatchObject({state: 'mismatch', code: 'custody-kid-mismatch'});

            // Exposed file mode (0o644)
            await fs.chmod(custodyPath, 0o644);
            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : kid
            })).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
            await fs.chmod(custodyPath, 0o600);

            // Exposed directory mode (0o755)
            await fs.chmod(fixture.layout.secretsDir, 0o755);
            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : kid
            })).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
            await fs.chmod(fixture.layout.secretsDir, 0o700);

            // Corrupt JSON
            await fs.writeFile(custodyPath, '{not-json', {mode: 0o600});
            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : kid
            })).toMatchObject({state: 'invalid', code: 'custody-invalid'});

            // Symlink custody file refused via O_NOFOLLOW
            const linkTarget = path.join(fixture.root, 'outside-custody.json');
            writePrivateCustodyFile({
                filePath              : linkTarget,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid,
                privateKeyDerBase64Url: privKey
            });
            await fs.rm(custodyPath);
            await fs.symlink(linkTarget, custodyPath);
            expect(inspectPrivateCustodyFile({
                filePath      : custodyPath,
                expectedTarget: mcTarget,
                expectedIssuer: DEFAULT_PUBLICATION_ISSUER,
                expectedKid   : kid
            })).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-3: restore fence in real SQLite MC blocks provisioning with fenced status without clearing fence or minting', async () => {
        const fixture = await createSetupFixture();
        try {
            const reserveBoot = buildReservationBootDescriptor({
                attemptId  : 'attempt-fence-1',
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                kid        : 'gen-fence-1',
                originRunId: RUN_A,
                target     : mcTarget
            });
            consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);

            // Real SQLite restore fence
            fixture.db.transaction(() =>
                fenceIdentityPublication(fixture.db, {...mcTarget, operation: 'fixture-restore', source: 'fixture', at: 100})
            ).immediate();

            let   mintCalls = 0;
            const res       = await provisionFamilyPublicationTrust({
                setupRoot        : fixture.setupRoot,
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                target,
                secretsDir       : fixture.layout.secretsDir,
                host             : fixture.host,
                readLineage      : fixture.readLineage,
                applyVerifierBoot: async () => { throw new Error('must not apply boot while fenced'); },
                generateKeyPair  : () => { mintCalls++; return mintEd25519Base64Url(); }
            });

            expect(res).toMatchObject({state: 'fenced', code: 'publication-restore-fenced'});
            expect(mintCalls).toBe(0);
            expect((await fixture.readLineage()).state).toBe('fenced');
        } finally {
            await fixture.cleanup();
        }
    });

    test('AC-3: real Compose overlay passes mount verification and negative leaks/missing phase-1 defaults fail closed', async () => {
        const composeText = await fs.readFile(composeOverlay, 'utf8');
        expect(verifyComposePublicationMounts({composeText})).toEqual({problems: [], valid: true});

        // Negative mutation 1: leak secret into mc-server
        const leakedMc = composeText.replace(
            '      NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}\n    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n',
            '      NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}\n    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n      - fleet-identity-publication-signer\n'
        );
        expect(verifyComposePublicationMounts({composeText: leakedMc}).valid).toBe(false);
        expect(verifyComposePublicationMounts({composeText: leakedMc}).problems.join('\n')).toContain('mc-server');

        // Negative mutation 2: pass private signer env var to mc-server
        const mcSignerEnv = composeText.replace(
            'NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}',
            'NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}\n      NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: /run/secrets/fleet-identity-publication-signer'
        );
        expect(verifyComposePublicationMounts({composeText: mcSignerEnv}).valid).toBe(false);

        // Negative mutation 3: leak secret into kb-server
        const leakedKb = composeText.replace(
            '    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n    # N=1 tenant bootstrap',
            '    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n      - fleet-identity-publication-signer\n    # N=1 tenant bootstrap'
        );
        expect(verifyComposePublicationMounts({composeText: leakedKb}).valid).toBe(false);

        // Negative mutation 4: leak custody bind into orchestrator volumes
        const leakedOrch = composeText.replace(
            '      - *host-edge-state-bind\n',
            '      - *host-edge-state-bind\n      - ./secrets/fleet-identity-publication-signer.json:/tmp/leak:ro\n'
        );
        expect(verifyComposePublicationMounts({composeText: leakedOrch}).valid).toBe(false);

        // Negative mutation 5: remove /dev/null phase-1 default on top-level secret
        const noDevNull = composeText.replace(
            '${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE:-/dev/null}',
            '${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE}'
        );
        expect(verifyComposePublicationMounts({composeText: noDevNull}).valid).toBe(false);

        // Negative mutation 6: remove empty default on fleet-server signer env var
        const noEmptyDefault = composeText.replace(
            'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: ${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE:-}',
            'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: /run/secrets/fleet-identity-publication-signer'
        );
        expect(verifyComposePublicationMounts({composeText: noEmptyDefault}).valid).toBe(false);
    });

    test('AC-3: recipe asks zero extra credential questions, setupRunRecord rejects privateKey fields, and planeWitnessClient.publicationLineage calls get_identity_publication_lineage', async () => {
        const fileQuestionIds = RECIPE_STEPS.filter(step => step.answer === 'file').map(step => step.id);
        expect(fileQuestionIds).toEqual(['plane-credential', 'provider-key']);

        const record = createSetupRecord({runId: RUN_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW});
        expect(() => withClass9(record, {current: {generate: {privateKey: 'secret-bytes'}}, retired: []}))
            .toThrow(/forbidden secret material/);
        expect(describeRecordProblem({...record, class9: {current: {nested: {privateKey: 'secret-bytes'}}, retired: []}}))
            .toBe('class9 contains forbidden secret material');

        const toolCalls = [];
        const client    = createPlaneWitnessClient({
            endpoint     : 'http://127.0.0.1:3102',
            credential   : 'pat-token',
            createSession: () => ({
                transport: {terminateSession: async () => {}},
                client   : {
                    connect : async () => {},
                    callTool: async ({name, arguments: args}) => {
                        toolCalls.push({name, args});
                        return {content: [{type: 'text', text: JSON.stringify({state: 'unadmitted', code: 'publication-not-provisioned'})}]};
                    },
                    close   : async () => {}
                }
            })
        });

        expect(await client.publicationLineage()).toEqual({state: 'unadmitted', code: 'publication-not-provisioned'});
        expect(toolCalls).toEqual([{name: 'get_identity_publication_lineage', args: {}}]);
        await client.close();
    });
});

test.describe('familyPublicationProvisioning (Cycle-1 RA-1..RA-4)', () => {
    test('RA-1: effect-gate containment stops cleanly on blocked earlier effect, failed compose-up, and blocked verify gates with zero publication writes or key generation', async () => {
        // Sub-case (a1): effectIds: ['compose-up'] when write-env is still pending
        const fixturePendingEnv = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixturePendingEnv.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reports     = [];
            let   readCalls = 0, mintCalls = 0;

            const afterSecrets = await performEffects({
                record           : fixturePendingEnv.record,
                recordPath       : fixturePendingEnv.recordPath,
                host             : fixturePendingEnv.host,
                layout           : fixturePendingEnv.layout,
                target,
                evaluation       : await fixturePendingEnv.evaluateHost(fixturePendingEnv.record),
                evaluate         : fixturePendingEnv.evaluateHost,
                effectIds        : [EFFECT_IDS.writeSecrets],
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: null
            });
            expect(reports).toEqual([]);
            expect(fsSync.existsSync(fixturePendingEnv.layout.envFile)).toBe(false);

            const afterComposeOnly = await performEffects({
                record           : afterSecrets,
                recordPath       : fixturePendingEnv.recordPath,
                host             : fixturePendingEnv.host,
                layout           : fixturePendingEnv.layout,
                target,
                evaluation       : await fixturePendingEnv.evaluateHost(afterSecrets),
                evaluate         : fixturePendingEnv.evaluateHost,
                effectIds        : [EFFECT_IDS.composeUp],
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: null,
                publication      : {
                    setupRoot      : fixturePendingEnv.setupRoot,
                    readLineage    : async () => { readCalls++; return fixturePendingEnv.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(reports).toHaveLength(1);
            expect(reports[0]).toContain(EFFECT_IDS.writeEnv);
            expect(readCalls).toBe(0);
            expect(mintCalls).toBe(0);
            expect(fixturePendingEnv.composeLog).toHaveLength(0);
            expect(fsSync.existsSync(fixturePendingEnv.layout.envFile)).toBe(false);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            expect(afterComposeOnly.class9).toBeUndefined();
        } finally {
            await fixturePendingEnv.cleanup();
        }

        // Sub-case (a2): write-secrets is reconcile-required (interrupted pending receipt)
        const fixtureReconcile = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixtureReconcile.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reports     = [];
            let   readCalls = 0, mintCalls = 0;

            const interrupted = withReceipt(fixtureReconcile.record, {
                effectId   : EFFECT_IDS.writeSecrets,
                outcome    : RECEIPT_OUTCOMES.pending,
                inputDigest: 'pending-secrets-digest',
                attemptedAt: '2026-12-04T06:00:00.000Z'
            });
            await persistSetupRecord(fixtureReconcile.recordPath, interrupted, fixtureReconcile.host);

            const evalReconcile = await fixtureReconcile.evaluateHost(interrupted);
            expect(evalReconcile.steps.find(s => s.id === EFFECT_IDS.writeSecrets).status).toBe(STEP_STATUSES.reconcileRequired);

            await performEffects({
                record           : interrupted,
                recordPath       : fixtureReconcile.recordPath,
                host             : fixtureReconcile.host,
                layout           : fixtureReconcile.layout,
                target,
                evaluation       : evalReconcile,
                evaluate         : fixtureReconcile.evaluateHost,
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: null,
                publication      : {
                    setupRoot      : fixtureReconcile.setupRoot,
                    readLineage    : async () => { readCalls++; return fixtureReconcile.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(reports).toHaveLength(1);
            expect(reports[0]).toContain(EFFECT_IDS.writeSecrets);
            expect(readCalls).toBe(0);
            expect(mintCalls).toBe(0);
            expect(fixtureReconcile.composeLog).toHaveLength(0);
            expect(fsSync.existsSync(fixtureReconcile.layout.envFile)).toBe(false);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
        } finally {
            await fixtureReconcile.cleanup();
        }

        // Sub-case (b): compose-up fails (receipt.outcome === 'failed') -> zero later publication writes/mint/compose
        const fixtureFailedCompose = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixtureFailedCompose.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reports     = [];
            let   composeAttempts = 0, readCalls = 0, readCallsAtComposeAttempt = 0, mintCalls = 0;

            const failingHost = createHost({
                fsModule: fixtureFailedCompose.host.fsModule,
                platform: fixtureFailedCompose.host.platform,
                uid     : fixtureFailedCompose.host.uid,
                now     : fixtureFailedCompose.host.now,
                run     : async (command, args, options) => {
                    if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                        composeAttempts++;
                        readCallsAtComposeAttempt = readCalls;
                        throw new Error('simulated docker compose up failure');
                    }
                    return fixtureFailedCompose.host.run(command, args, options);
                }
            });

            const res = await performEffects({
                record           : fixtureFailedCompose.record,
                recordPath       : fixtureFailedCompose.recordPath,
                host             : failingHost,
                layout           : fixtureFailedCompose.layout,
                target,
                evaluation       : await fixtureFailedCompose.evaluateHost(fixtureFailedCompose.record),
                evaluate         : fixtureFailedCompose.evaluateHost,
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: null,
                publication      : {
                    setupRoot      : fixtureFailedCompose.setupRoot,
                    readLineage    : async () => { readCalls++; return fixtureFailedCompose.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(findReceipt(res, EFFECT_IDS.composeUp)?.outcome).toBe(RECEIPT_OUTCOMES.failed);
            expect(composeAttempts).toBe(1);
            expect(readCalls).toBe(1);
            expect(readCalls - readCallsAtComposeAttempt).toBe(0);
            expect(mintCalls).toBe(0);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            const envAfter = await fs.readFile(fixtureFailedCompose.layout.envFile, 'utf8');
            expect(envAfter).not.toContain('NEO_IDENTITY_PUBLICATION_BOOT');
            expect(res.class9).toBeUndefined();
        } finally {
            await fixtureFailedCompose.cleanup();
        }

        // Sub-case (c1 & c2): effectIds: ['verify'] when register-forge is pending, or served-plane is not ok
        const fixtureVerifyGate = await createSetupFixture();
        try {
            const custodyPath = path.join(fixtureVerifyGate.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            let   readCalls   = 0, mintCalls = 0;

            // Bring plane up without registering forge
            let rec = await performEffects({
                record           : fixtureVerifyGate.record,
                recordPath       : fixtureVerifyGate.recordPath,
                host             : fixtureVerifyGate.host,
                layout           : fixtureVerifyGate.layout,
                target,
                evaluation       : await fixtureVerifyGate.evaluateHost(fixtureVerifyGate.record),
                evaluate         : fixtureVerifyGate.evaluateHost,
                effectIds        : [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp],
                report           : () => {},
                configSourcePath,
                createPlaneClient: null
            });
            expect(fixtureVerifyGate.composeLog).toHaveLength(1);

            const evalForgePending = await fixtureVerifyGate.evaluateHost(rec);
            expect(evalForgePending.steps.find(s => s.id === EFFECT_IDS.registerForge).status).toBe(STEP_STATUSES.pending);

            const reportsC1 = [];
            rec = await performEffects({
                record           : rec,
                recordPath       : fixtureVerifyGate.recordPath,
                host             : fixtureVerifyGate.host,
                layout           : fixtureVerifyGate.layout,
                target,
                evaluation       : evalForgePending,
                evaluate         : fixtureVerifyGate.evaluateHost,
                effectIds        : [EFFECT_IDS.verify],
                report           : msg => reportsC1.push(msg),
                configSourcePath,
                createPlaneClient: fixtureVerifyGate.planeClientFactory,
                publication      : {
                    setupRoot      : fixtureVerifyGate.setupRoot,
                    readLineage    : async () => { readCalls++; return fixtureVerifyGate.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });
            expect(reportsC1).toHaveLength(1);
            expect(reportsC1[0]).toContain(EFFECT_IDS.registerForge);
            expect(readCalls).toBe(0);
            expect(mintCalls).toBe(0);
            expect(fixtureVerifyGate.composeLog).toHaveLength(1);
            expect(fsSync.existsSync(custodyPath)).toBe(false);

            // Register forge cleanly, then fail served-plane gate on verify
            rec = await performEffects({
                record           : rec,
                recordPath       : fixtureVerifyGate.recordPath,
                host             : fixtureVerifyGate.host,
                layout           : fixtureVerifyGate.layout,
                target,
                evaluation       : await fixtureVerifyGate.evaluateHost(rec),
                evaluate         : fixtureVerifyGate.evaluateHost,
                effectIds        : [EFFECT_IDS.registerForge],
                report           : () => {},
                configSourcePath,
                createPlaneClient: null
            });

            const evalServedFailed = await evaluateRecipe({
                target,
                record   : rec,
                presets,
                now      : fixtureVerifyGate.host.now,
                observers: {
                    ...productionObservers({
                        layout: fixtureVerifyGate.layout,
                        host  : fixtureVerifyGate.host,
                        probe : async () => ({
                            host        : {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'},
                            guest       : null,
                            observed    : {},
                            runningPlane: {project: fixtureVerifyGate.layout.composeProject}
                        }),
                        healthcheck: async () => null,
                        validate   : async ({preset: chosenPreset}) => ({
                            provider : {ok: true, model: 'm'},
                            embedding: {ok: true, dimension: chosenPreset.vectorDimension}
                        })
                    })
                }
            });
            expect(evalServedFailed.steps.find(s => s.id === EFFECT_IDS.registerForge).status).toBe(STEP_STATUSES.ok);
            expect(evalServedFailed.steps.find(s => s.id === 'served-plane').status).toBe(STEP_STATUSES.failed);

            const reportsC2 = [];
            await performEffects({
                record           : rec,
                recordPath       : fixtureVerifyGate.recordPath,
                host             : fixtureVerifyGate.host,
                layout           : fixtureVerifyGate.layout,
                target,
                evaluation       : evalServedFailed,
                effectIds        : [EFFECT_IDS.verify],
                report           : msg => reportsC2.push(msg),
                configSourcePath,
                createPlaneClient: fixtureVerifyGate.planeClientFactory,
                publication      : {
                    setupRoot      : fixtureVerifyGate.setupRoot,
                    readLineage    : async () => { readCalls++; return fixtureVerifyGate.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(reportsC2).toHaveLength(1);
            expect(reportsC2[0]).toContain('served-plane');
            expect(readCalls).toBe(0);
            expect(mintCalls).toBe(0);
            expect(fixtureVerifyGate.composeLog).toHaveLength(1);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
        } finally {
            await fixtureVerifyGate.cleanup();
        }
    });

    test('RA-2: preserves bound .env byte-for-byte and refuses before write-env/compose-up on missing/mismatched custody or malformed carrier, returning absent only on genuine first provisioning', async () => {
        const fixture = await createSetupFixture();
        try {
            const custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);

            // Genuine first provisioning before any .env or class9 record -> absent
            expect(inspectPreservedPublicationEnv({
                envFile   : fixture.layout.envFile,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : fixture.record
            })).toEqual({code: null, env: null, reason: null, state: 'absent'});

            // Complete RUN_A to bind trust
            const boundRecord = await performEffects({
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(fixture.record),
                evaluate         : fixture.evaluateHost,
                report           : () => {},
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot    : fixture.setupRoot,
                    readLineage  : fixture.readLineage,
                    mintAttemptId: () => 'attempt-ra2-1',
                    mintKid      : () => 'gen-ra2-1'
                }
            });
            expect(boundRecord.class9.current.consume.outcome).toBe('consumed');

            const
                boundEnvBytes = await fs.readFile(fixture.layout.envFile),
                custodyBackup = await fs.readFile(custodyPath),
                composeCount0 = fixture.composeLog.length,
                runBPath      = setupRecordPath(fixture.setupRoot, RUN_B);

            let recordB = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            recordB     = (await recordConsent({stepId: 'preset', answer: 'local-full', record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB     = (await recordConsent({stepId: 'plane-credential', answer: fixture.patPath, record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB     = (await recordConsent({stepId: 'desktop-wake', answer: 'declined', record: recordB, recordPath: runBPath, host: fixture.host})).record;

            // (a1) Missing custody file -> refuses BEFORE write-env and compose-up, preserves .env byte-for-byte
            await fs.rm(custodyPath);
            let   readCalls      = 0, mintCalls = 0;
            const missingReports = [];
            await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(recordB),
                evaluate         : fixture.evaluateHost,
                report           : msg => missingReports.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : async () => { readCalls++; return fixture.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });
            expect(missingReports).toHaveLength(1);
            expect(missingReports[0]).toContain('custody-missing');
            expect((await fs.readFile(fixture.layout.envFile)).equals(boundEnvBytes)).toBe(true);
            expect(fixture.composeLog).toHaveLength(composeCount0);
            expect(mintCalls).toBe(0);
            expect(readCalls).toBe(0);

            // (a2) Mismatched custody key -> refuses custody-fingerprint-mismatch, preserves .env byte-for-byte
            writePrivateCustodyFile({
                filePath              : custodyPath,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid                   : 'gen-ra2-1',
                privateKeyDerBase64Url: mintEd25519Base64Url()
            });
            const mismatchReports = [];
            await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(recordB),
                evaluate         : fixture.evaluateHost,
                report           : msg => mismatchReports.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : async () => { readCalls++; return fixture.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });
            expect(mismatchReports).toHaveLength(1);
            expect(mismatchReports[0]).toContain('custody-fingerprint-mismatch');
            expect((await fs.readFile(fixture.layout.envFile)).equals(boundEnvBytes)).toBe(true);
            expect(fixture.composeLog).toHaveLength(composeCount0);
            expect(mintCalls).toBe(0);
            expect(readCalls).toBe(0);

            // Restore valid custody, then test (b1) malformed NEO_IDENTITY_PUBLICATION_BOOT in .env
            await fs.writeFile(custodyPath, custodyBackup, {mode: 0o600});
            const malformedText = boundEnvBytes.toString('utf8').replace(
                /^NEO_IDENTITY_PUBLICATION_BOOT=.*$/m,
                'NEO_IDENTITY_PUBLICATION_BOOT={not-valid-json'
            );
            await fs.writeFile(fixture.layout.envFile, malformedText, {mode: 0o600});
            const malformedBytes = Buffer.from(malformedText, 'utf8');

            expect(inspectPreservedPublicationEnv({
                envFile   : fixture.layout.envFile,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : recordB
            })).toMatchObject({state: 'refused', code: 'carrier-publication-malformed', env: null});

            const malformedReports = [];
            await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(recordB),
                evaluate         : fixture.evaluateHost,
                report           : msg => malformedReports.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : async () => { readCalls++; return fixture.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });
            expect(malformedReports).toHaveLength(1);
            expect(malformedReports[0]).toContain('carrier-publication-malformed');
            expect((await fs.readFile(fixture.layout.envFile)).equals(malformedBytes)).toBe(true);
            expect(fixture.composeLog).toHaveLength(composeCount0);
            expect(mintCalls).toBe(0);
            expect(readCalls).toBe(0);

            // Signer host file without NEO_IDENTITY_PUBLICATION_BOOT -> refused (never absent)
            await fs.writeFile(
                fixture.layout.envFile,
                `NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=${custodyPath}\nNEO_IDENTITY_PUBLICATION_BOOT=null\n`,
                {mode: 0o600}
            );
            expect(inspectPreservedPublicationEnv({
                envFile   : fixture.layout.envFile,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : recordB
            })).toMatchObject({state: 'refused', code: 'carrier-publication-malformed', env: null});

            // (b2) Unset carrier defaults while private custody still exists -> refused; removing custody yields genuine first provisioning -> absent
            await fs.writeFile(
                fixture.layout.envFile,
                'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE=\nNEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=/dev/null\nNEO_IDENTITY_PUBLICATION_BOOT=null\n',
                {mode: 0o600}
            );
            expect(inspectPreservedPublicationEnv({
                envFile   : fixture.layout.envFile,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : recordB
            })).toMatchObject({state: 'refused', code: 'carrier-missing-with-existing-custody', env: null});
            await fs.rm(custodyPath);
            expect(inspectPreservedPublicationEnv({
                envFile   : fixture.layout.envFile,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : recordB
            })).toEqual({code: null, env: null, reason: null, state: 'absent'});
        } finally {
            await fixture.cleanup();
        }
    });

    test('RA-3: normal fresh-run update settles write-env and compose-up to ok through productionObservers + evaluateRecipe and verifies fresh consumed-generation agreement (with negative mismatch control)', async () => {
        const fixture = await createSetupFixture({desktopWake: 'declined'});
        try {
            const custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            await performEffects({
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(fixture.record),
                evaluate         : fixture.evaluateHost,
                report           : () => {},
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot    : fixture.setupRoot,
                    readLineage  : fixture.readLineage,
                    mintAttemptId: () => 'attempt-ra3-1',
                    mintKid      : () => 'gen-ra3-1'
                }
            });

            const
                boundEnvBefore  = parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8')),
                boundBootBefore = boundEnvBefore.NEO_IDENTITY_PUBLICATION_BOOT,
                boundSignerHost = boundEnvBefore.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE,
                runBPath        = setupRecordPath(fixture.setupRoot, RUN_B);

            // Fresh RUN_B updating desktop-wake ('declined' -> 'enabled') over previously bound trust
            let recordB = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            recordB     = (await recordConsent({stepId: 'preset', answer: 'local-small', record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB     = (await recordConsent({stepId: 'plane-credential', answer: fixture.patPath, record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB     = (await recordConsent({stepId: 'desktop-wake', answer: 'enabled', record: recordB, recordPath: runBPath, host: fixture.host})).record;

            const observers = productionObservers({
                layout: fixture.layout,
                host  : fixture.host,
                probe : async () => ({
                    host        : {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'},
                    guest       : null,
                    observed    : {},
                    runningPlane: fixture.composeLog.length > 0 ? {project: fixture.layout.composeProject} : null
                }),
                healthcheck: async () => ({plane: {id: target.planeId, dataRoot: target.dataRoot}, status: 'healthy'}),
                validate   : async ({preset: chosenPreset}) => ({
                    provider : {ok: true, model: 'm'},
                    embedding: {ok: true, dimension: chosenPreset.vectorDimension}
                })
            });
            const evaluateReal = rec => evaluateRecipe({target, record: rec, presets, now: fixture.host.now, observers});

            const reportsB = [];
            const updatedB = await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await evaluateReal(recordB),
                evaluate         : evaluateReal,
                effectIds        : [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp],
                report           : msg => reportsB.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : fixture.readLineage,
                    generateKeyPair: () => { throw new Error('normal update must never re-mint bound trust'); }
                }
            });
            expect(reportsB).toEqual([]);

            // Evaluate with REAL productionObservers (real envCarrier, runningPlane, and consentedInputs inputKeys)
            const
                settledEval  = await evaluateReal(updatedB),
                writeEnvStep = settledEval.steps.find(s => s.id === EFFECT_IDS.writeEnv),
                composeStep  = settledEval.steps.find(s => s.id === EFFECT_IDS.composeUp),
                writeEnvObs  = await observers.envCarrier(target, {record: updatedB}),
                composeObs   = await observers.runningPlane(target, {record: updatedB});

            expect(writeEnvStep.status).toBe(STEP_STATUSES.ok);
            expect(writeEnvStep.earlierInput).toBeUndefined();
            expect(writeEnvStep.receipt).toBe(RECEIPT_OUTCOMES.accepted);
            expect(composeStep.status).toBe(STEP_STATUSES.ok);
            expect(composeStep.earlierInput).toBeUndefined();
            expect(composeStep.receipt).toBe(RECEIPT_OUTCOMES.accepted);
            expect(findReceipt(updatedB, EFFECT_IDS.writeEnv).inputKey).toBe(writeEnvObs.inputKey);
            expect(findReceipt(updatedB, EFFECT_IDS.composeUp).inputKey).toBe(composeObs.inputKey);

            const envAfterRunB = parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8'));
            expect(envAfterRunB.NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBootBefore);
            expect(envAfterRunB.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(boundSignerHost);
            expect(envAfterRunB.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
            expect(envAfterRunB.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR).toBe(path.join(fixture.stateRoot, 'wake-receiver', 'records'));

            // Negative control: stale carrier triggers applyPhaseBoot sync, and mismatched post-sync readLineage() is refused with bound-sync-witness-mismatch
            const staleCarrierText = (await fs.readFile(fixture.layout.envFile, 'utf8'))
                .split(/\r?\n/)
                .filter(line => !line.startsWith('NEO_IDENTITY_PUBLICATION_BOOT=') &&
                    !line.startsWith('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=') &&
                    !line.startsWith('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE='))
                .join('\n');
            await fs.writeFile(fixture.layout.envFile, staleCarrierText, {mode: 0o600});

            const liveBound         = await fixture.readLineage();
            let   lineageCall       = 0;
            const mismatchedSyncRes = await provisionPublicationInSetup({
                setupRoot  : fixture.setupRoot,
                record     : updatedB,
                recordPath : runBPath,
                host       : fixture.host,
                layout     : fixture.layout,
                target,
                readLineage: async () => {
                    lineageCall++;
                    if (lineageCall === 1) return liveBound;
                    // Post-sync fresh observation disagrees on kid/head -> must refuse bound-sync-witness-mismatch
                    return {
                        ...liveBound,
                        reservation: {...liveBound.reservation, kid: 'gen-stale-mismatch'}
                    };
                },
                generateKeyPair: () => { throw new Error('sync must not mint'); }
            });
            expect(lineageCall).toBe(2);
            expect(mismatchedSyncRes).toMatchObject({state: 'refused', code: 'bound-sync-witness-mismatch'});

            // Positive sync control: when stale carrier is synced and post-sync readLineage agrees, settles bound
            await fs.writeFile(fixture.layout.envFile, staleCarrierText, {mode: 0o600});
            const syncedRes = await provisionPublicationInSetup({
                setupRoot      : fixture.setupRoot,
                record         : updatedB,
                recordPath     : runBPath,
                host           : fixture.host,
                layout         : fixture.layout,
                target,
                readLineage    : async () => liveBound,
                generateKeyPair: () => { throw new Error('sync must not mint'); }
            });
            expect(syncedRes).toMatchObject({
                state      : 'bound',
                kid        : 'gen-ra3-1',
                head       : liveBound.head,
                fingerprint: liveBound.fingerprint
            });
            expect(fsSync.existsSync(custodyPath)).toBe(true);
            expect(parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8')).NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBootBefore);
        } finally {
            await fixture.cleanup();
        }
    });

    test('RA-4: writePrivateCustodyFile refuses overwrite with custody-already-exists and concurrent RUN_B/RUN_C recovery serializes create-once to 1 generation, 1 dispatch, and identical bound state', async () => {
        // Part (a): Direct writePrivateCustodyFile non-overwrite test
        const fixtureA = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixtureA.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                key1        = mintEd25519Base64Url(),
                key2        = mintEd25519Base64Url();

            const first = writePrivateCustodyFile({
                filePath              : custodyPath,
                target                : mcTarget,
                issuer                : DEFAULT_PUBLICATION_ISSUER,
                kid                   : 'gen-ra4-direct',
                privateKeyDerBase64Url: key1
            });
            expect(first.state).toBe('valid');

            const beforeBytes = await fs.readFile(custodyPath);
            let   caught      = null;
            try {
                writePrivateCustodyFile({
                    filePath              : custodyPath,
                    target                : mcTarget,
                    issuer                : DEFAULT_PUBLICATION_ISSUER,
                    kid                   : 'gen-ra4-direct',
                    privateKeyDerBase64Url: key2
                });
            } catch (error) {
                caught = error;
            }
            expect(caught).not.toBeNull();
            expect(caught.code).toBe('custody-already-exists');
            expect((await fs.readFile(custodyPath)).equals(beforeBytes)).toBe(true);
            const entries = await fs.readdir(fixtureA.layout.secretsDir);
            expect(entries).toEqual([PUBLICATION_SIGNER_SECRET_NAME]);
        } finally {
            await fixtureA.cleanup();
        }

        // Part (b): Concurrent recovery across RUN_B and RUN_C from RUN_A reservation (generate === null, custody absent)
        const fixtureB = await createSetupFixture();
        try {
            const
                attemptId   = 'attempt-ra4-concurrent',
                kid         = 'gen-ra4-concurrent',
                custodyPath = path.join(fixtureB.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reserveBoot = buildReservationBootDescriptor({
                    attemptId,
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    target     : mcTarget
                }),
                reserved    = consumeIdentityPublicationBoot(fixtureB.db, reserveBoot, mcTarget);
            fixtureB.setBootText(reserveBoot);

            const originRecord = withClass9(fixtureB.record, {
                current: {
                    attemptId,
                    consume    : null,
                    generate   : null,
                    issuer     : DEFAULT_PUBLICATION_ISSUER,
                    kid,
                    originRunId: RUN_A,
                    reserve    : {
                        dispatchedAt        : '2026-12-04T06:00:00.000Z',
                        expectedPreviousHead: null,
                        failureCode         : null,
                        intendedNextHead    : reserved.head,
                        outcome             : 'witnessed',
                        witnessedAt         : '2026-12-04T06:00:02.000Z',
                        witnessedHead       : reserved.head
                    },
                    target     : mcTarget
                },
                retired: []
            });
            await persistSetupRecord(fixtureB.recordPath, originRecord, fixtureB.host);

            const
                runBPath = setupRecordPath(fixtureB.setupRoot, RUN_B),
                runCPath = setupRecordPath(fixtureB.setupRoot, RUN_C),
                recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixtureB.host.now}),
                recordC  = createSetupRecord({runId: RUN_C, target, recipeVersion: RECIPE_VERSION, now: fixtureB.host.now});
            await persistSetupRecord(runBPath, recordB, fixtureB.host);
            await persistSetupRecord(runCPath, recordC, fixtureB.host);

            let   generateDispatches = 0;
            const spyFs              = {
                ...fs,
                rename: async (src, dst) => {
                    if (path.resolve(dst) === path.resolve(fixtureB.recordPath)) {
                        const snapshot = JSON.parse(await fs.readFile(src, 'utf8'));
                        if (snapshot?.class9?.current?.generate?.outcome === 'dispatched') {
                            generateDispatches++;
                        }
                    }
                    return fs.rename(src, dst);
                }
            };
            const spyHost = createHost({
                fsModule: spyFs,
                platform: fixtureB.host.platform,
                uid     : fixtureB.host.uid,
                now     : fixtureB.host.now,
                run     : fixtureB.host.run
            });

            let   mintCalls              = 0, winnerCustodyBytes = null;
            const delayedGenerateKeyPair = async () => {
                mintCalls++;
                await new Promise(resolve => setTimeout(resolve, 40));
                return mintEd25519Base64Url();
            };
            const applyVerifierBoot = async ({bootJson}) => {
                consumeIdentityPublicationBoot(fixtureB.db, bootJson, mcTarget);
                fixtureB.setBootText(bootJson);
                if (!winnerCustodyBytes && fsSync.existsSync(custodyPath)) {
                    winnerCustodyBytes = await fs.readFile(custodyPath);
                }
                return {};
            };

            const [resB, resC] = await Promise.all([
                provisionFamilyPublicationTrust({
                    setupRoot      : fixtureB.setupRoot,
                    record         : recordB,
                    recordPath     : runBPath,
                    target,
                    secretsDir     : fixtureB.layout.secretsDir,
                    host           : spyHost,
                    readLineage    : fixtureB.readLineage,
                    applyVerifierBoot,
                    generateKeyPair: delayedGenerateKeyPair
                }),
                provisionFamilyPublicationTrust({
                    setupRoot      : fixtureB.setupRoot,
                    record         : recordC,
                    recordPath     : runCPath,
                    target,
                    secretsDir     : fixtureB.layout.secretsDir,
                    host           : spyHost,
                    readLineage    : fixtureB.readLineage,
                    applyVerifierBoot,
                    generateKeyPair: delayedGenerateKeyPair
                })
            ]);

            expect(mintCalls).toBe(1);
            expect(generateDispatches).toBe(1);
            expect(winnerCustodyBytes).not.toBeNull();
            expect((await fs.readFile(custodyPath)).equals(winnerCustodyBytes)).toBe(true);

            expect(resB).toMatchObject({state: 'bound', originRunId: RUN_A, kid});
            expect(resC).toMatchObject({state: 'bound', originRunId: RUN_A, kid});
            expect(resB.fingerprint).toBe(resC.fingerprint);
            expect(resB.kid).toBe(resC.kid);
            expect(resB.head).toBe(resC.head);
        } finally {
            await fixtureB.cleanup();
        }
    });
});

test.describe('familyPublicationProvisioning (Round-3 RA-1, RA-2, RA-4)', () => {
    test('RA-1: verify-only selection runs read-only on an unprovisioned ready plane, and compose-up without write-env never writes .env or provisions', async () => {
        // Sub-case (a): effectIds: [verify] on an unprovisioned ready plane runs read-only
        const fixtureVerify = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixtureVerify.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                envPath     = path.resolve(fixtureVerify.layout.envFile);

            const readyRecord = await performEffects({
                record           : fixtureVerify.record,
                recordPath       : fixtureVerify.recordPath,
                host             : fixtureVerify.host,
                layout           : fixtureVerify.layout,
                target,
                evaluation       : await fixtureVerify.evaluateHost(fixtureVerify.record),
                evaluate         : fixtureVerify.evaluateHost,
                effectIds        : [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge],
                report           : () => {},
                configSourcePath,
                createPlaneClient: null
            });
            expect(fixtureVerify.composeLog).toHaveLength(1);
            expect(readyRecord.class9).toBeUndefined();
            expect(fsSync.existsSync(custodyPath)).toBe(false);

            const readyEval = await fixtureVerify.evaluateHost(readyRecord);
            for (const stepId of [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge, 'served-plane', 'validation']) {
                expect(readyEval.steps.find(s => s.id === stepId)?.status).toBe(STEP_STATUSES.ok);
            }

            const
                envBytesBefore   = await fs.readFile(envPath),
                envLogLenBefore  = fixtureVerify.envLog.length,
                composeLenBefore = fixtureVerify.composeLog.length,
                reports          = [];
            let   envWriteCalls  = 0, readCalls = 0, mintCalls = 0;

            const spyFs = {
                ...fixtureVerify.host.fsModule,
                writeFile: async (filePath, data, options) => {
                    if (path.resolve(filePath) === envPath) envWriteCalls++;
                    return fixtureVerify.host.fsModule.writeFile(filePath, data, options);
                },
                rename: async (src, dst) => {
                    if (path.resolve(dst) === envPath) envWriteCalls++;
                    return fixtureVerify.host.fsModule.rename(src, dst);
                }
            };
            const spyHost = createHost({
                fsModule: spyFs,
                platform: fixtureVerify.host.platform,
                uid     : fixtureVerify.host.uid,
                now     : fixtureVerify.host.now,
                run     : fixtureVerify.host.run
            });

            const verified = await performEffects({
                record           : readyRecord,
                recordPath       : fixtureVerify.recordPath,
                host             : spyHost,
                layout           : fixtureVerify.layout,
                target,
                evaluation       : readyEval,
                evaluate         : fixtureVerify.evaluateHost,
                effectIds        : [EFFECT_IDS.verify],
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: fixtureVerify.planeClientFactory,
                publication      : {
                    setupRoot      : fixtureVerify.setupRoot,
                    readLineage    : async () => { readCalls++; return fixtureVerify.readLineage(); },
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(reports).toEqual([]);
            expect(findReceipt(verified, EFFECT_IDS.verify)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(envWriteCalls).toBe(0);
            expect(mintCalls).toBe(0);
            expect(readCalls).toBe(0);
            expect(fixtureVerify.envLog).toHaveLength(envLogLenBefore);
            expect(fixtureVerify.composeLog).toHaveLength(composeLenBefore);
            expect((await fs.readFile(envPath)).equals(envBytesBefore)).toBe(true);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            expect(verified.class9).toBeUndefined();
        } finally {
            await fixtureVerify.cleanup();
        }

        // Sub-case (b): effectIds: [compose-up] without write-env never mutates .env or runs provisioning
        const fixtureComposeOnly = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixtureComposeOnly.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                envPath     = path.resolve(fixtureComposeOnly.layout.envFile);

            const preCompose = await performEffects({
                record           : fixtureComposeOnly.record,
                recordPath       : fixtureComposeOnly.recordPath,
                host             : fixtureComposeOnly.host,
                layout           : fixtureComposeOnly.layout,
                target,
                evaluation       : await fixtureComposeOnly.evaluateHost(fixtureComposeOnly.record),
                evaluate         : fixtureComposeOnly.evaluateHost,
                effectIds        : [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv],
                report           : () => {},
                configSourcePath,
                createPlaneClient: null
            });

            const
                envBytesBefore  = await fs.readFile(envPath),
                envLogLenBefore = fixtureComposeOnly.envLog.length,
                reports         = [];
            let   envWriteCalls = 0, mintCalls = 0;

            const spyFs = {
                ...fixtureComposeOnly.host.fsModule,
                writeFile: async (filePath, data, options) => {
                    if (path.resolve(filePath) === envPath) envWriteCalls++;
                    return fixtureComposeOnly.host.fsModule.writeFile(filePath, data, options);
                },
                rename: async (src, dst) => {
                    if (path.resolve(dst) === envPath) envWriteCalls++;
                    return fixtureComposeOnly.host.fsModule.rename(src, dst);
                }
            };
            const spyHost = createHost({
                fsModule: spyFs,
                platform: fixtureComposeOnly.host.platform,
                uid     : fixtureComposeOnly.host.uid,
                now     : fixtureComposeOnly.host.now,
                run     : fixtureComposeOnly.host.run
            });

            const afterCompose = await performEffects({
                record           : preCompose,
                recordPath       : fixtureComposeOnly.recordPath,
                host             : spyHost,
                layout           : fixtureComposeOnly.layout,
                target,
                evaluation       : await fixtureComposeOnly.evaluateHost(preCompose),
                evaluate         : fixtureComposeOnly.evaluateHost,
                effectIds        : [EFFECT_IDS.composeUp],
                report           : msg => reports.push(msg),
                configSourcePath,
                createPlaneClient: null,
                publication      : {
                    setupRoot      : fixtureComposeOnly.setupRoot,
                    readLineage    : fixtureComposeOnly.readLineage,
                    generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
                }
            });

            expect(reports).toEqual([]);
            expect(findReceipt(afterCompose, EFFECT_IDS.composeUp)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(envWriteCalls).toBe(0);
            expect(mintCalls).toBe(0);
            expect(fixtureComposeOnly.composeLog).toHaveLength(1);
            expect(fixtureComposeOnly.composeLog[0].bootText).toBeNull();
            expect(fixtureComposeOnly.envLog).toHaveLength(envLogLenBefore + 1);
            expect((await fs.readFile(envPath)).equals(envBytesBefore)).toBe(true);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            expect(afterCompose.class9).toBeUndefined();
        } finally {
            await fixtureComposeOnly.cleanup();
        }
    });

    test('RA-2: fresh run after lost .env refuses before write-env and compose-up across custody-present, bound-lineage, and running-plane-unavailable cases', async () => {
        const fixture = await createSetupFixture();
        try {
            const
                custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                envPath     = path.resolve(fixture.layout.envFile);

            const boundRecord = await performEffects({
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                host             : fixture.host,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(fixture.record),
                evaluate         : fixture.evaluateHost,
                report           : () => {},
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot    : fixture.setupRoot,
                    readLineage  : fixture.readLineage,
                    mintAttemptId: () => 'attempt-ra2-lost-env',
                    mintKid      : () => 'gen-ra2-lost-env'
                }
            });
            expect(boundRecord.class9.current.consume.outcome).toBe('consumed');

            // Delete .env carrier and start a fresh run without class9 history
            await fs.rm(envPath);
            const
                composeLen0 = fixture.composeLog.length,
                runBPath    = setupRecordPath(fixture.setupRoot, RUN_B);
            let recordB     = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            recordB         = (await recordConsent({stepId: 'preset', answer: 'local-small', record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB         = (await recordConsent({stepId: 'plane-credential', answer: fixture.patPath, record: recordB, recordPath: runBPath, host: fixture.host})).record;
            recordB         = (await recordConsent({stepId: 'desktop-wake', answer: 'declined', record: recordB, recordPath: runBPath, host: fixture.host})).record;

            let envWriteCalls = 0;
            const spyFs = {
                ...fixture.host.fsModule,
                writeFile: async (filePath, data, options) => {
                    if (path.resolve(filePath) === envPath) envWriteCalls++;
                    return fixture.host.fsModule.writeFile(filePath, data, options);
                },
                rename: async (src, dst) => {
                    if (path.resolve(dst) === envPath) envWriteCalls++;
                    return fixture.host.fsModule.rename(src, dst);
                }
            };
            const spyHost = createHost({
                fsModule: spyFs,
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                now     : fixture.host.now,
                run     : fixture.host.run
            });

            // (a) .env deleted while private custody still exists on disk
            expect(inspectPreservedPublicationEnv({
                envFile   : envPath,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : recordB
            })).toMatchObject({state: 'refused', code: 'carrier-missing-with-existing-custody', env: null});

            let   readCallsA = 0, mintCallsA = 0;
            const reportsA   = [];
            const resA       = await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : spyHost,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(recordB),
                evaluate         : fixture.evaluateHost,
                report           : msg => reportsA.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : async () => { readCallsA++; return fixture.readLineage(); },
                    generateKeyPair: () => { mintCallsA++; return mintEd25519Base64Url(); }
                }
            });
            expect(reportsA).toHaveLength(1);
            expect(reportsA[0]).toContain('carrier-missing-with-existing-custody');
            expect(envWriteCalls).toBe(0);
            expect(fsSync.existsSync(envPath)).toBe(false);
            expect(fixture.composeLog).toHaveLength(composeLen0);
            expect(mintCallsA).toBe(0);
            expect(readCallsA).toBe(0);
            expect(findReceipt(resA, EFFECT_IDS.writeEnv)).toBeNull();
            expect(findReceipt(resA, EFFECT_IDS.composeUp)).toBeNull();

            // (b) BOTH .env and custody deleted while live plane lineage reports bound
            await fs.rm(custodyPath);
            expect(inspectPreservedPublicationEnv({
                envFile   : envPath,
                target,
                secretsDir: fixture.layout.secretsDir,
                record    : recordB
            })).toEqual({code: null, env: null, reason: null, state: 'absent'});

            let   readCallsB = 0, mintCallsB = 0;
            const reportsB   = [];
            const resB       = await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : spyHost,
                layout           : fixture.layout,
                target,
                evaluation       : await fixture.evaluateHost(recordB),
                evaluate         : fixture.evaluateHost,
                report           : msg => reportsB.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : async () => { readCallsB++; return fixture.readLineage(); },
                    generateKeyPair: () => { mintCallsB++; return mintEd25519Base64Url(); }
                }
            });
            expect(reportsB).toHaveLength(1);
            expect(reportsB[0]).toContain('bound');
            expect(envWriteCalls).toBe(0);
            expect(fsSync.existsSync(envPath)).toBe(false);
            expect(fixture.composeLog).toHaveLength(composeLen0);
            expect(mintCallsB).toBe(0);
            expect(readCallsB).toBe(1);
            expect(findReceipt(resB, EFFECT_IDS.writeEnv)).toBeNull();
            expect(findReceipt(resB, EFFECT_IDS.composeUp)).toBeNull();

            // (c) BOTH .env and custody deleted while running compose stack is up (productionObservers + evaluateRecipe) and readLineage is unavailable
            const observersC = productionObservers({
                layout: fixture.layout,
                host  : spyHost,
                probe : async () => ({
                    host        : {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'},
                    guest       : null,
                    observed    : {},
                    runningPlane: {project: fixture.layout.composeProject}
                }),
                healthcheck: async () => { throw COLD; },
                validate   : async ({preset: chosenPreset}) => ({
                    provider : {ok: true, model: 'm'},
                    embedding: {ok: true, dimension: chosenPreset.vectorDimension}
                })
            });
            const evaluateC = rec => evaluateRecipe({target, record: rec, presets, now: spyHost.now, observers: observersC});
            const evalC     = await evaluateC(recordB);
            expect(evalC.steps.find(s => s.id === EFFECT_IDS.composeUp)?.observed?.present).toBe(true);
            expect(evalC.steps.find(s => s.id === 'served-plane')?.status).toBe(STEP_STATUSES.unknown);

            let   readCallsC = 0, mintCallsC = 0;
            const reportsC   = [];
            const resC       = await performEffects({
                record           : recordB,
                recordPath       : runBPath,
                host             : spyHost,
                layout           : fixture.layout,
                target,
                evaluation       : evalC,
                evaluate         : evaluateC,
                report           : msg => reportsC.push(msg),
                configSourcePath,
                createPlaneClient: fixture.planeClientFactory,
                publication      : {
                    setupRoot      : fixture.setupRoot,
                    readLineage    : async () => {
                        readCallsC++;
                        return {state: 'unavailable', target: mcTarget, code: 'plane-lineage-unavailable'};
                    },
                    generateKeyPair: () => { mintCallsC++; return mintEd25519Base64Url(); }
                }
            });
            expect(reportsC).toHaveLength(1);
            expect(reportsC[0]).toContain('plane-lineage-unavailable');
            expect(envWriteCalls).toBe(0);
            expect(fsSync.existsSync(envPath)).toBe(false);
            expect(fixture.composeLog).toHaveLength(composeLen0);
            expect(mintCallsC).toBe(0);
            expect(readCallsC).toBe(1);
            expect(findReceipt(resC, EFFECT_IDS.writeEnv)).toBeNull();
            expect(findReceipt(resC, EFFECT_IDS.composeUp)).toBeNull();
        } finally {
            await fixture.cleanup();
        }
    });

    test('RA-4: ownership-safe stale-lock reclaim, ownership-safe release, and real two-OS-process concurrent recovery converge once', async () => {
        // Part (a): Deterministic stale-lock reclaim race using withProvisioningLock
        const raceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ra4-lock-race-'));
        try {
            const
                lockKey  = createHash('sha256').update(`${mcTarget.planeId}\0${mcTarget.dataRoot}`, 'utf8').digest('hex').slice(0, 16),
                lockPath = path.join(raceRoot, `.class9-provisioning-${lockKey}.lock`),
                staleAt  = new Date(Date.now() - 120000);

            await fs.writeFile(
                lockPath,
                JSON.stringify({acquiredAt: staleAt.getTime(), pid: 999999, token: 'dead0000-0000-4000-8000-000000001111'}) + '\n',
                {mode: 0o600}
            );
            await fs.utimes(lockPath, staleAt, staleAt);

            let resolveBObserved, resolveAAcquired;
            const
                bObservedPromise = new Promise(resolve => { resolveBObserved = resolve; }),
                aAcquiredPromise = new Promise(resolve => { resolveAAcquired = resolve; });

            let
                active             = 0,
                maxActive          = 0,
                aExited            = false,
                aToken             = null,
                aSawOwnLockAtExit  = false,
                bObservedDeadToken = null;

            const callerBPromise = withProvisioningLock({
                setupRoot      : raceRoot,
                target         : mcTarget,
                staleMs        : 1000,
                timeoutMs      : 5000,
                pid            : 22222,
                isAlive        : p => p === 11111 || p === 22222,
                onBeforeReclaim: async ({observed}) => {
                    bObservedDeadToken = observed.token;
                    resolveBObserved();
                    await aAcquiredPromise;
                }
            }, async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                expect(aExited).toBe(true);
                active--;
                return 'b-done';
            });

            await bObservedPromise;

            const callerAPromise = withProvisioningLock({
                setupRoot: raceRoot,
                target   : mcTarget,
                staleMs  : 1000,
                timeoutMs: 5000,
                pid      : 11111,
                isAlive  : p => p === 11111 || p === 22222
            }, async ({token}) => {
                active++;
                maxActive = Math.max(maxActive, active);
                aToken    = token;
                resolveAAcquired();
                // Hold lock while Caller B finishes onBeforeReclaim and attempts reclaim
                await new Promise(resolve => setTimeout(resolve, 90));
                const onDisk = JSON.parse(await fs.readFile(lockPath, 'utf8'));
                aSawOwnLockAtExit = onDisk.token === token && onDisk.pid === 11111;
                aExited           = true;
                active--;
                return 'a-done';
            });

            const [resA, resB] = await Promise.all([callerAPromise, callerBPromise]);
            expect(resA).toBe('a-done');
            expect(resB).toBe('b-done');
            expect(bObservedDeadToken).toBe('dead0000-0000-4000-8000-000000001111');
            expect(aToken).toBeTruthy();
            expect(aSawOwnLockAtExit).toBe(true);
            expect(maxActive).toBe(1);
            expect(fsSync.existsSync(lockPath)).toBe(false);
        } finally {
            await fs.rm(raceRoot, {recursive: true, force: true});
        }

        // Part (b): Ownership-safe release leaves another holder's replacement lock intact
        const releaseRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ra4-lock-release-'));
        try {
            const
                lockKey  = createHash('sha256').update(`${mcTarget.planeId}\0${mcTarget.dataRoot}`, 'utf8').digest('hex').slice(0, 16),
                lockPath = path.join(releaseRoot, `.class9-provisioning-${lockKey}.lock`);

            await withProvisioningLock({
                setupRoot      : releaseRoot,
                target         : mcTarget,
                pid            : 11111,
                isAlive        : () => true,
                onBeforeRelease: async () => {
                    await fs.unlink(lockPath);
                    await fs.writeFile(
                        lockPath,
                        JSON.stringify({acquiredAt: Date.now(), pid: 424242, token: 'aaaa0000-0000-4000-8000-000000002222'}) + '\n',
                        {mode: 0o600}
                    );
                }
            }, async () => 'done');

            expect(fsSync.existsSync(lockPath)).toBe(true);
            const remaining = JSON.parse(await fs.readFile(lockPath, 'utf8'));
            expect(remaining).toMatchObject({pid: 424242, token: 'aaaa0000-0000-4000-8000-000000002222'});
        } finally {
            await fs.rm(releaseRoot, {recursive: true, force: true});
        }

        // Part (c): Real two-OS-process concurrent recovery over a pre-seeded stale dead-PID lock and shared reservation
        const procRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ra4-two-proc-'));
        try {
            const
                RUN_PROC_A       = '3c4d5e6f-7a8b-4901-bcde-f01234567890',
                RUN_PROC_B       = '4d5e6f7a-8b9c-4012-8def-012345678901',
                setupRoot        = path.join(procRoot, 'setup'),
                secretsDir       = path.join(procRoot, 'secrets'),
                custodyPath      = path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                dbPath           = path.join(procRoot, 'mc.sqlite'),
                bootPath         = path.join(procRoot, 'boot.txt'),
                eventsPath       = path.join(procRoot, 'events.ndjson'),
                goPath           = path.join(procRoot, 'go.flag'),
                workerPath       = path.join(procRoot, 'worker.mjs'),
                originRecordPath = setupRecordPath(setupRoot, RUN_A),
                runProcAPath     = setupRecordPath(setupRoot, RUN_PROC_A),
                runProcBPath     = setupRecordPath(setupRoot, RUN_PROC_B),
                attemptId        = 'attempt-ra4-two-proc',
                kid              = 'gen-ra4-two-proc';

            await fs.mkdir(setupRoot, {recursive: true, mode: 0o700});
            await fs.mkdir(secretsDir, {recursive: true, mode: 0o700});

            const db = new Database(dbPath);
            db.exec(`
                CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL);
                CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);
            `);
            const reserveBoot = buildReservationBootDescriptor({
                attemptId,
                issuer     : DEFAULT_PUBLICATION_ISSUER,
                kid,
                originRunId: RUN_A,
                target     : mcTarget
            });
            const reserved = consumeIdentityPublicationBoot(db, reserveBoot, mcTarget);
            db.close();
            await fs.writeFile(bootPath, reserveBoot, 'utf8');

            const
                host         = createHost({fsModule: fs, platform: () => 'darwin', uid: () => process.getuid(), now: () => NOW}),
                originBase   = createSetupRecord({runId: RUN_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW}),
                originRecord = withClass9(originBase, {
                    current: {
                        attemptId,
                        consume    : null,
                        generate   : null,
                        issuer     : DEFAULT_PUBLICATION_ISSUER,
                        kid,
                        originRunId: RUN_A,
                        reserve    : {
                            dispatchedAt        : '2026-12-04T06:00:00.000Z',
                            expectedPreviousHead: null,
                            failureCode         : null,
                            intendedNextHead    : reserved.head,
                            outcome             : 'witnessed',
                            witnessedAt         : '2026-12-04T06:00:02.000Z',
                            witnessedHead       : reserved.head
                        },
                        target     : mcTarget
                    },
                    retired: []
                });
            await persistSetupRecord(originRecordPath, originRecord, host);
            await persistSetupRecord(runProcAPath, createSetupRecord({runId: RUN_PROC_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), host);
            await persistSetupRecord(runProcBPath, createSetupRecord({runId: RUN_PROC_B, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), host);

            // Pre-seed stale dead-PID lock so both OS processes race on reclaim + create-once recovery
            const
                lockKey  = createHash('sha256').update(`${mcTarget.planeId}\0${mcTarget.dataRoot}`, 'utf8').digest('hex').slice(0, 16),
                lockPath = path.join(setupRoot, `.class9-provisioning-${lockKey}.lock`),
                staleAt  = new Date(Date.now() - 120000);
            await fs.writeFile(
                lockPath,
                JSON.stringify({acquiredAt: staleAt.getTime(), pid: 999999, token: 'dead0000-0000-4000-8000-000000009999'}) + '\n',
                {mode: 0o600}
            );
            await fs.utimes(lockPath, staleAt, staleAt);

            const workerSource = `
import Database from ${JSON.stringify(path.join(brainRoot, 'node_modules/better-sqlite3/lib/index.js'))};
import {createHash, generateKeyPairSync} from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const {
    PUBLICATION_SIGNER_SECRET_NAME,
    provisionFamilyPublicationTrust
} = await import(pathToFileURL(${JSON.stringify(path.join(brainRoot, 'ai/services/fleet/familyPublicationProvisioning.mjs'))}).href);
const {createHost} = await import(pathToFileURL(${JSON.stringify(path.join(brainRoot, 'ai/services/fleet/hostEffects.mjs'))}).href);
const {readSetupRecord} = await import(pathToFileURL(${JSON.stringify(path.join(brainRoot, 'ai/services/fleet/setupRunRecord.mjs'))}).href);
const {
    consumeIdentityPublicationBoot,
    readIdentityPublicationLineage
} = await import(pathToFileURL(${JSON.stringify(path.join(brainRoot, 'ai/services/memory-core/helpers/identityPublicationLineage.mjs'))}).href);

const [runId, recordPath, readyPath] = process.argv.slice(2);
const setupRoot        = ${JSON.stringify(setupRoot)};
const secretsDir       = ${JSON.stringify(secretsDir)};
const dbPath           = ${JSON.stringify(dbPath)};
const bootPath         = ${JSON.stringify(bootPath)};
const eventsPath       = ${JSON.stringify(eventsPath)};
const goPath           = ${JSON.stringify(goPath)};
const originRecordPath = ${JSON.stringify(originRecordPath)};
const target           = ${JSON.stringify(target)};
const mcTarget         = ${JSON.stringify(mcTarget)};
const custodyPath      = path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME);

const logEvent = payload => fsSync.appendFileSync(eventsPath, JSON.stringify({pid: process.pid, runId, ...payload}) + '\\n', 'utf8');

const db = new Database(dbPath);
db.pragma('busy_timeout = 5000');

const spyFs = {
    ...fs,
    rename: async (src, dst) => {
        if (path.resolve(dst) === path.resolve(originRecordPath)) {
            const snapshot = JSON.parse(await fs.readFile(src, 'utf8'));
            if (snapshot?.class9?.current?.generate?.outcome === 'dispatched') {
                logEvent({event: 'dispatch'});
            }
        }
        return fs.rename(src, dst);
    }
};
const host = createHost({
    fsModule: spyFs,
    platform: () => 'darwin',
    uid     : () => process.getuid(),
    now     : () => Date.now()
});

const loaded = await readSetupRecord(recordPath, {fsModule: fs});
fsSync.writeFileSync(readyPath, String(process.pid), 'utf8');
while (!fsSync.existsSync(goPath)) {
    await new Promise(resolve => setTimeout(resolve, 10));
}

const result = await provisionFamilyPublicationTrust({
    setupRoot,
    record    : loaded.record,
    recordPath,
    target,
    secretsDir,
    host,
    readLineage: () => {
        const bootText = fsSync.existsSync(bootPath) ? fsSync.readFileSync(bootPath, 'utf8') : null;
        return readIdentityPublicationLineage(db, bootText, mcTarget);
    },
    applyVerifierBoot: async ({bootJson}) => {
        consumeIdentityPublicationBoot(db, bootJson, mcTarget);
        const tmpBoot = bootPath + '.tmp-' + process.pid;
        fsSync.writeFileSync(tmpBoot, bootJson, 'utf8');
        fsSync.renameSync(tmpBoot, bootPath);
        const custodySha256 = fsSync.existsSync(custodyPath)
            ? createHash('sha256').update(fsSync.readFileSync(custodyPath)).digest('hex')
            : null;
        logEvent({event: 'applyVerifierBoot', custodySha256});
        return {};
    },
    generateKeyPair: async () => {
        logEvent({event: 'generateKeyPair'});
        await new Promise(resolve => setTimeout(resolve, 60));
        const {privateKey} = generateKeyPairSync('ed25519');
        return privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
    }
});

db.close();
process.stdout.write(JSON.stringify({pid: process.pid, runId, result}) + '\\n');
`;
            await fs.writeFile(workerPath, workerSource, 'utf8');

            const
                readyA = path.join(procRoot, 'ready-a.flag'),
                readyB = path.join(procRoot, 'ready-b.flag');

            const runChild = (runId, recordPath, readyPath) => new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [workerPath, runId, recordPath, readyPath], {
                    cwd  : brainRoot,
                    stdio: ['ignore', 'pipe', 'pipe']
                });
                let stdout = '', stderr = '';
                child.stdout.on('data', chunk => { stdout += chunk; });
                child.stderr.on('data', chunk => { stderr += chunk; });
                child.on('error', reject);
                child.on('close', code => resolve({code, stdout, stderr}));
            });

            const
                procAPromise = runChild(RUN_PROC_A, runProcAPath, readyA),
                procBPromise = runChild(RUN_PROC_B, runProcBPath, readyB);

            while (!fsSync.existsSync(readyA) || !fsSync.existsSync(readyB)) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            await fs.writeFile(goPath, 'go\n', 'utf8');

            const [procAOut, procBOut] = await Promise.all([procAPromise, procBPromise]);
            expect(procAOut.code).toBe(0);
            expect(procBOut.code).toBe(0);

            const
                parsedA = JSON.parse(procAOut.stdout.trim()),
                parsedB = JSON.parse(procBOut.stdout.trim());

            expect(parsedA.pid).not.toBe(parsedB.pid);
            expect(parsedA.result).toMatchObject({state: 'bound', attemptId, kid, originRunId: RUN_A});
            expect(parsedB.result).toMatchObject({state: 'bound', attemptId, kid, originRunId: RUN_A});
            expect(parsedA.result.fingerprint).toBe(parsedB.result.fingerprint);
            expect(parsedA.result.head).toBe(parsedB.result.head);

            const events = (await fs.readFile(eventsPath, 'utf8'))
                .trim()
                .split('\n')
                .map(line => JSON.parse(line));

            const
                mintEvents     = events.filter(e => e.event === 'generateKeyPair'),
                dispatchEvents = events.filter(e => e.event === 'dispatch'),
                bootEvents     = events.filter(e => e.event === 'applyVerifierBoot');

            expect(mintEvents).toHaveLength(1);
            expect(dispatchEvents).toHaveLength(1);
            expect(bootEvents).toHaveLength(1);

            const finalCustodySha256 = createHash('sha256').update(await fs.readFile(custodyPath)).digest('hex');
            expect(bootEvents[0].custodySha256).toBe(finalCustodySha256);
        } finally {
            await fs.rm(procRoot, {recursive: true, force: true});
        }
    });
});
