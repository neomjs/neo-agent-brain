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
    db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL); CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);');
    return db;
}

/** @summary Parses KEY=VALUE lines from an env carrier string without mutating process.env. */
function parseEnvLines(envText) {
    const out = {};
    for (const rawLine of envText.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith('#')) continue;
        const eq = rawLine.indexOf('=');
        if (eq > 0) out[rawLine.slice(0, eq)] = rawLine.slice(eq + 1);
    }
    return out;
}

/** @summary Mints a fresh Ed25519 PKCS8 DER base64url private key. */
function mintEd25519Base64Url() {
    return generateKeyPairSync('ed25519').privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
}

/** @summary Writes a private signing custody file for mcTarget with default issuer. */
function writeCustody(filePath, kid, privateKeyDerBase64Url = mintEd25519Base64Url()) {
    return writePrivateCustodyFile({filePath, target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, kid, privateKeyDerBase64Url});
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
    const
        privKey = createPrivateKey({key: Buffer.from(privateKeyDerBase64Url, 'base64url'), format: 'der', type: 'pkcs8'}),
        payload = Buffer.from(stringifyCanonicalJson({
            version  : 1,
            purpose  : 'identity-family-publication',
            audience,
            issuer,
            kid,
            issuedAt : now,
            expiresAt: now + 300000,
            operation: {kind: 'baseline', operationId: 'op-1'}
        })),
        sig     = sign(null, Buffer.concat([Buffer.from('neo.identity-family-publication.v1\0'), payload]), privKey);
    return `${payload.toString('base64url')}.${sig.toString('base64url')}`;
}

/** @summary Builds productionObservers + evaluateRecipe evaluator for a setup fixture. */
function makeObservers(fixture, {host = fixture.host, probe, healthcheck} = {}) {
    const observers = productionObservers({
        layout: fixture.layout,
        host,
        probe : probe ?? (async () => ({
            host        : {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'},
            guest       : null,
            observed    : {},
            runningPlane: fixture.composeLog.length > 0 ? {project: fixture.layout.composeProject} : null
        })),
        healthcheck: healthcheck ?? (async () => {
            if (fixture.composeLog.length === 0) throw COLD;
            return {plane: {id: target.planeId, dataRoot: target.dataRoot}, status: 'healthy'};
        }),
        validate   : async ({preset: chosenPreset}) => ({
            provider : {ok: true, model: 'm'},
            embedding: {ok: true, dimension: chosenPreset.vectorDimension}
        })
    });
    return {observers, evaluate: rec => evaluateRecipe({target, record: rec, presets, now: host.now, observers})};
}

/** @summary Creates and persists a consented setup record for a given runId. */
async function createConsentedRecord(fixture, runId, {preset = 'local-small', desktopWake = 'declined'} = {}) {
    const recordPath = setupRecordPath(fixture.setupRoot, runId);
    let   record     = createSetupRecord({runId, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
    await persistSetupRecord(recordPath, record, fixture.host);
    record = (await recordConsent({stepId: 'preset', answer: preset, record, recordPath, host: fixture.host})).record;
    record = (await recordConsent({stepId: 'plane-credential', answer: fixture.patPath, record, recordPath, host: fixture.host})).record;
    record = (await recordConsent({stepId: 'desktop-wake', answer: desktopWake, record, recordPath, host: fixture.host})).record;
    return {record, recordPath};
}

/** @summary Constructs a canonical class9.current section payload for test fixtures. */
function makeClass9Section({attemptId, kid, originRunId = RUN_A, reservedHead, reserveOutcome = 'witnessed', generate = null, consume = null}) {
    const witnessed = reserveOutcome === 'witnessed';
    return {
        current: {
            attemptId,
            consume,
            generate,
            issuer : DEFAULT_PUBLICATION_ISSUER,
            kid,
            originRunId,
            reserve: {
                dispatchedAt        : '2026-12-04T06:00:00.000Z',
                expectedPreviousHead: null,
                failureCode         : null,
                intendedNextHead    : reservedHead,
                outcome             : reserveOutcome,
                witnessedAt         : witnessed ? '2026-12-04T06:00:02.000Z' : null,
                witnessedHead       : witnessed ? reservedHead : null
            },
            target     : mcTarget
        },
        retired: []
    };
}

/** @summary Seeds a phase-1 MC reservation and corresponding RUN_A origin setup record on disk. */
async function seedReservedOrigin(fixture, {
    attemptId,
    kid,
    originRunId = RUN_A,
    reserveOutcome = 'witnessed',
    withCustody = false,
    withBoundMc = false,
    generate = null,
    consume = null,
    buildSections = null,
    transformOrigin = null
}) {
    const
        custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
        reserveBoot = buildReservationBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId, target: mcTarget}),
        reserved    = consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
    fixture.setBootText(reserveBoot);

    const custody      = withCustody ? writeCustody(custodyPath, kid) : null;
    let   boundBoot    = null;
    let   boundWitness = null;
    if (withBoundMc) {
        boundBoot    = buildBoundTrustBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId, publicKey: custody.publicKey, target: mcTarget});
        boundWitness = consumeIdentityPublicationBoot(fixture.db, boundBoot, mcTarget);
        fixture.setBootText(boundBoot);
    }

    const
        sections     = buildSections ? buildSections({custody, custodyPath, reserved, boundWitness}) : {generate, consume},
        baseOrigin   = transformOrigin ? transformOrigin(fixture.record) : fixture.record,
        originRecord = withClass9(baseOrigin, makeClass9Section({attemptId, kid, originRunId, reservedHead: reserved.head, reserveOutcome, ...sections}));
    await persistSetupRecord(fixture.recordPath, originRecord, fixture.host);
    return {boundBoot, boundWitness, custody, custodyPath, originRecord, reserveBoot, reserved};
}

/** @summary Wraps a host with filesystem spies for .env writes and origin generate-dispatch writes. */
function createSpiedHost(baseHost, {envPath, originRecordPath, onEnvWrite, onOriginDispatch} = {}) {
    const
        resolvedEnv    = envPath ? path.resolve(envPath) : null,
        resolvedOrigin = originRecordPath ? path.resolve(originRecordPath) : null,
        baseFs         = baseHost.fsModule;

    return createHost({
        fsModule: {
            ...baseFs,
            writeFile: async (filePath, data, options) => {
                if (resolvedEnv && path.resolve(filePath) === resolvedEnv) onEnvWrite?.();
                return baseFs.writeFile(filePath, data, options);
            },
            rename: async (src, dst) => {
                const resolvedDst = path.resolve(dst);
                if (resolvedEnv && resolvedDst === resolvedEnv) onEnvWrite?.();
                if (resolvedOrigin && resolvedDst === resolvedOrigin && onOriginDispatch) {
                    const snapshot = JSON.parse(await baseFs.readFile(src, 'utf8'));
                    if (snapshot?.class9?.current?.generate?.outcome === 'dispatched') onOriginDispatch(snapshot);
                }
                return baseFs.rename(src, dst);
            }
        },
        platform: baseHost.platform,
        uid     : baseHost.uid,
        now     : baseHost.now,
        run     : baseHost.run
    });
}

/** @summary Creates a publication option bag with counters for readLineage and generateKeyPair calls. */
function makeCountedPublication(fixture, {readLineage = fixture.readLineage, generateKeyPair = mintEd25519Base64Url, ...rest} = {}) {
    const counts      = {read: 0, mint: 0};
    const publication = {
        setupRoot      : fixture.setupRoot,
        readLineage    : async () => { counts.read++; return readLineage(); },
        generateKeyPair: () => { counts.mint++; return generateKeyPair(); },
        ...rest
    };
    return {counts, publication};
}

/** @summary Runs performEffects with fixture defaults and optional overrides. */
function runSetupEffects(fixture, {
    record = fixture.record,
    recordPath = fixture.recordPath,
    host = fixture.host,
    evaluate = fixture.evaluateHost,
    evaluation,
    effectIds,
    report = () => {},
    createPlaneClient = fixture.planeClientFactory,
    publication
} = {}) {
    return (async () => performEffects({
        record,
        recordPath,
        host,
        layout    : fixture.layout,
        target,
        evaluation: evaluation ?? await evaluate(record),
        evaluate,
        ...(effectIds ? {effectIds} : {}),
        report,
        configSourcePath,
        createPlaneClient,
        ...(publication ? {publication} : {})
    }))();
}

/** @summary Runs provisionPublicationInSetup with fixture defaults and optional overrides. */
function runProvisionInSetup(fixture, {record = fixture.record, recordPath = fixture.recordPath, host = fixture.host, readLineage = fixture.readLineage, ...rest} = {}) {
    return provisionPublicationInSetup({setupRoot: fixture.setupRoot, record, recordPath, host, layout: fixture.layout, target, readLineage, ...rest});
}

/** @summary Computes the class-9 provisioning lock path for mcTarget inside dir. */
function class9LockPath(dir) {
    const key = createHash('sha256').update(`${mcTarget.planeId}\0${mcTarget.dataRoot}`, 'utf8').digest('hex').slice(0, 16);
    return path.join(dir, `.class9-provisioning-${key}.lock`);
}

/** @summary Writes a stale dead-PID fileLease holder JSON onto disk for reclaim tests. */
async function writeStaleLease(dir, {pid = 999999, owner = 'class9-provisioning', ownerToken = 'dead0000-0000-4000-8000-000000001111', ageMs = 120000} = {}) {
    const
        lockPath = class9LockPath(dir),
        staleAt  = new Date(Date.now() - ageMs),
        staleIso = staleAt.toISOString();
    await fs.writeFile(lockPath, JSON.stringify({pid, owner, ownerToken, startedAt: staleIso, lastPulse: staleIso}), {mode: 0o600});
    await fs.utimes(lockPath, staleAt, staleAt);
    return lockPath;
}

/** @summary Runs a callback with a disposable temporary directory that is always removed afterward. */
async function withTempDir(prefix, fn) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try { return await fn(dir); }
    finally { await fs.rm(dir, {recursive: true, force: true}); }
}

/** @summary Asserts that a parsed .env object carries the bound publication trust coordinates. */
function expectBoundEnv(parsedEnv, expectedBoot, expectedSignerHost) {
    expect(parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(expectedBoot);
    expect(parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(expectedSignerHost);
    expect(parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
}

/** @summary Creates a disposable host setup environment backed by real filesystem + real SQLite MC. */
async function createSetupFixture({runId = RUN_A, preset = 'local-small', desktopWake = 'declined'} = {}) {
    const
        root       = await fs.mkdtemp(path.join(os.tmpdir(), 'family-pub-prov-')),
        stateRoot  = path.join(root, 'state'),
        setupRoot  = path.join(stateRoot, 'setup'),
        homeDir    = path.join(root, 'home'),
        recordPath = setupRecordPath(setupRoot, runId),
        patPath    = path.join(root, 'operator', 'plane-pat'),
        db         = openMcDatabase(),
        forge      = scriptedForge(),
        composeLog = [],
        envLog     = [];

    let bootText       = null;
    let tick           = 0;
    let lastMountedDir = null;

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

    const mountedDir = () => path.join(stateRoot, desktopWake === 'enabled' ? 'wake-receiver' : 'wake-receiver-disabled', 'records');

    const host = createHost({
        fsModule: fs,
        platform: () => 'darwin',
        uid     : () => typeof process.getuid === 'function' ? process.getuid() : 501,
        now     : () => NOW + (++tick * 1000),
        run     : async (command, args) => {
            if (command === 'docker' && args[0] === 'ps') return {stdout: composeLog.length > 0 ? 'cid-mc-1\n' : '', stderr: ''};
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
                if (parsedEnv.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR) lastMountedDir = parsedEnv.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR;

                const
                    diskSnapshot = await fs.readFile(recordPath, 'utf8').then(JSON.parse, () => null),
                    mcWitness    = bootText !== null ? consumeIdentityPublicationBoot(db, bootText, mcTarget) : null;

                envLog.push({envText, parsedEnv, bootText});
                composeLog.push({parsedEnv, bootText, mcWitness, diskSnapshot});
                return {stdout: '', stderr: ''};
            }
            if (args.includes(FORGE_CLI)) return {stdout: JSON.stringify(forge(args.slice(args.indexOf(FORGE_CLI) + 1))), stderr: ''};
            return {stdout: '', stderr: ''};
        }
    });

    await fs.mkdir(path.dirname(patPath), {recursive: true});
    await fs.writeFile(patPath, `${PAT}\n`, {mode: 0o600});
    await fs.mkdir(setupRoot, {recursive: true, mode: 0o700});

    let record = createSetupRecord({runId, target, recipeVersion: RECIPE_VERSION, now: host.now});
    await persistSetupRecord(recordPath, record, host);
    record = (await recordConsent({stepId: 'preset', answer: preset, record, recordPath, host})).record;
    record = (await recordConsent({stepId: 'plane-credential', answer: patPath, record, recordPath, host})).record;
    record = (await recordConsent({stepId: 'desktop-wake', answer: desktopWake, record, recordPath, host})).record;

    const fixture = {
        root,
        stateRoot,
        setupRoot,
        recordPath,
        patPath,
        db,
        layout,
        host,
        record,
        composeLog,
        envLog,
        readLineage       : () => readIdentityPublicationLineage(db, bootText, mcTarget),
        getBootText       : () => bootText,
        setBootText       : next => { bootText = next; },
        planeClientFactory: ({endpoint, credential}) => {
            let written = null;
            return {
                endpoint,
                credential,
                addMemory  : async content => { written = content.prompt; return {id: 'mem-1', sessionId: 's', timestamp: 't'}; },
                recentTurns: async () => ({count: 1, turns: [{id: 'mem-1', prompt: written}], nextCursor: null}),
                recall     : async () => ({count: 1, results: [{id: 'mem-1', prompt: written}]}),
                close      : async () => {}
            };
        },
        cleanup: async () => {
            db.close();
            await fs.chmod(layout.secretsDir, 0o700).catch(() => {});
            await fs.chmod(path.join(layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME), 0o600).catch(() => {});
            await fs.rm(root, {recursive: true, force: true});
        }
    };
    fixture.evaluateHost = makeObservers(fixture).evaluate;
    return fixture;
}

/** @summary Runs a callback with a disposable setup fixture and guarantees cleanup. */
async function withFixture(fn, opts) {
    const fixture = await createSetupFixture(opts);
    try { return await fn(fixture); }
    finally { await fixture.cleanup(); }
}

/** @summary Provisions a bound class-9 plane inside a disposable fixture and passes it to fn. */
async function withBoundFixture(fn, {attemptId = 'attempt-bound-1', kid = 'gen-bound-1', desktopWake = 'declined'} = {}) {
    return withFixture(async fixture => {
        const boundRecord = await runSetupEffects(fixture, {
            publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => attemptId, mintKid: () => kid}
        });
        expect(boundRecord.class9.current.consume.outcome).toBe('consumed');
        return fn({
            fixture,
            boundRecord,
            custodyPath: path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
            envPath    : path.resolve(fixture.layout.envFile)
        });
    }, {desktopWake});
}

test.describe('familyPublicationProvisioning', () => {
    test('fresh install provisions verifier-first in one resumable update, persists dispatch-before-mint, enforces 0o700/0o600 custody, and verifies consumed agreement in real SQLite', async () => {
        await withFixture(async fixture => {
            const
                custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reports     = [];
            let mintCalls     = 0;
            let diskAtMint    = null;
            let custodyAtMint = null;

            const record = await runSetupEffects(fixture, {
                report     : msg => reports.push(msg),
                publication: {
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
            expect(diskAtMint.class9.current.reserve.outcome).toBe('witnessed');
            expect(diskAtMint.class9.current.generate).toMatchObject({outcome: 'dispatched', custodyPath});
            expect(fixture.composeLog).toHaveLength(3);

            const [initialUp, phase1Up, phase2Up] = fixture.composeLog;
            expect(initialUp.bootText).toBeNull();
            expect(initialUp.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBeUndefined();
            expect(initialUp.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBeUndefined();

            expect(phase1Up.diskSnapshot.class9.current.reserve.outcome).toBe('dispatched');
            expect(phase1Up.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBeDefined();
            expect(phase1Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBeUndefined();
            expect(phase1Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBeUndefined();
            expect(JSON.parse(phase1Up.bootText)).toEqual({issuer: DEFAULT_PUBLICATION_ISSUER, reservation: {attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A}, target: mcTarget, trust: null, version: 1});
            expect(phase1Up.mcWitness).toMatchObject({state: 'reserved', fingerprint: null});

            const
                dirStat  = await fs.lstat(fixture.layout.secretsDir),
                fileStat = await fs.lstat(custodyPath),
                rawCust  = await fs.readFile(custodyPath, 'utf8'),
                custJson = JSON.parse(rawCust),
                derived  = deriveEd25519Spki(custJson.privateKey);

            expect(dirStat.mode & 0o777).toBe(0o700);
            expect(fileStat.mode & 0o777).toBe(0o600);
            expect(Object.keys(custJson).sort()).toEqual(['issuer', 'kid', 'privateKey', 'target', 'version']);
            expect(custJson).toMatchObject({version: 1, target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-fresh-1'});
            expect(rawCust.trimEnd()).toBe(stringifyCanonicalJson(custJson));
            expect(derived).not.toBeNull();

            expectBoundEnv(phase2Up.parsedEnv, phase2Up.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT, custodyPath);
            expect(JSON.parse(phase2Up.bootText)).toEqual({issuer: DEFAULT_PUBLICATION_ISSUER, reservation: {attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A}, target: mcTarget, trust: [{kid: 'gen-fresh-1', publicKey: derived.publicKey}], version: 1});
            expect(phase2Up.mcWitness).toMatchObject({
                state      : 'bound',
                fingerprint: derived.fingerprint,
                head       : expectedBoundHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A, fingerprint: derived.fingerprint})
            });

            const finalRecordRaw = await fs.readFile(fixture.recordPath, 'utf8');
            expect(finalRecordRaw).not.toContain('privateKey');
            expect(finalRecordRaw).not.toContain(custJson.privateKey);
            expect(record.class9.current.consume).toMatchObject({outcome: 'consumed', witnessedFingerprint: derived.fingerprint, witnessedHead: phase2Up.mcWitness.head});
            expect(findReceipt(record, EFFECT_IDS.verify).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const envelope = signPublicationEnvelope(custJson.privateKey, {kid: 'gen-fresh-1'});
            const verified = fixture.db.transaction(() => verifyIdentityPublicationInTransaction(fixture.db, fixture.getBootText(), mcTarget, envelope, 1000)).immediate();
            expect(verified.authenticated).toBe(true);
        });
    });

    test('first ordinary upgrade on pre-existing accepted plane provisions class9 in one update and preserves class9 across archived receipt replacements', async () => {
        await withFixture(async fixture => {
            let record = await runSetupEffects(fixture, {createPlaneClient: null});
            expect(record.class9).toBeUndefined();
            expect(findReceipt(record, EFFECT_IDS.writeEnv).outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(findReceipt(record, EFFECT_IDS.composeUp).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const preUpgradeEval = await fixture.evaluateHost(record);
            expect(preUpgradeEval.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.ok);
            expect(preUpgradeEval.steps.find(s => s.id === EFFECT_IDS.composeUp).status).toBe(STEP_STATUSES.ok);

            const reports               = [];
            const {counts, publication} = makeCountedPublication(fixture, {mintAttemptId: () => 'attempt-upgrade-1', mintKid: () => 'gen-upgrade-1'});
            record = await runSetupEffects(fixture, {record, evaluation: preUpgradeEval, report: msg => reports.push(msg), publication});

            expect(reports).toEqual([]);
            expect(counts.mint).toBe(1);
            expect(record.class9.current.consume.outcome).toBe('consumed');
            expect(record.history.some(entry => entry.effectId === EFFECT_IDS.writeEnv)).toBe(true);
            expect(record.history.some(entry => entry.effectId === EFFECT_IDS.composeUp)).toBe(true);
            expect(findReceipt(record, EFFECT_IDS.verify).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const
                boundEnvBefore  = parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8')),
                boundBootBefore = boundEnvBefore.NEO_IDENTITY_PUBLICATION_BOOT,
                boundSignerHost = boundEnvBefore.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE,
                boundHeadBefore = record.class9.current.consume.witnessedHead;

            record = (await recordConsent({stepId: 'preset', answer: 'local-full', record, recordPath: fixture.recordPath, host: fixture.host})).record;
            const afterConsentEval = await fixture.evaluateHost(record);
            expect(afterConsentEval.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.pending);

            const noReMint = {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: () => { throw new Error('must never mint replacement key after bound'); }};
            const updated  = await runSetupEffects(fixture, {record, evaluation: afterConsentEval, report: msg => reports.push(msg), publication: noReMint});

            expect(reports).toEqual([]);
            const afterEnv = parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8'));
            expectBoundEnv(afterEnv, boundBootBefore, boundSignerHost);
            expect(JSON.parse(afterEnv.NEO_IDENTITY_PUBLICATION_BOOT).trust).not.toBeNull();
            expect(updated.class9.current.consume.witnessedHead).toBe(boundHeadBefore);
            expect((await fixture.readLineage()).state).toBe('bound');

            const
                {record: recordB, recordPath: runBPath} = await createConsentedRecord(fixture, RUN_B, {preset: 'local-full', desktopWake: 'enabled'}),
                composeCountBeforeRunB                  = fixture.composeLog.length,
                reportsB                                = [],
                evalB                                   = await fixture.evaluateHost(recordB);

            expect(evalB.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.pending);
            await runSetupEffects(fixture, {record: recordB, recordPath: runBPath, evaluation: evalB, effectIds: [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp], report: msg => reportsB.push(msg), publication: noReMint});

            expect(reportsB).toEqual([]);
            const runBComposes = fixture.composeLog.slice(composeCountBeforeRunB);
            expect(runBComposes.length).toBeGreaterThan(0);
            for (const entry of runBComposes) expectBoundEnv(entry.parsedEnv, boundBootBefore, boundSignerHost);
            expectBoundEnv(parseEnvLines(await fs.readFile(fixture.layout.envFile, 'utf8')), boundBootBefore, boundSignerHost);
        });
    });

    test('resumes interrupted phase-1 reserve before MC consumes using same attemptId, kid, and originRunId', async () => {
        await withFixture(async fixture => {
            const
                attemptId = 'attempt-int-reserve',
                kid       = 'gen-int-reserve',
                parked    = withClass9(fixture.record, makeClass9Section({
                    attemptId,
                    kid,
                    reservedHead  : expectedReservationHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId, kid, originRunId: RUN_A}),
                    reserveOutcome: 'dispatched'
                }));
            await persistSetupRecord(fixture.recordPath, parked, fixture.host);

            let   mintCalls = 0;
            const result    = await runProvisionInSetup(fixture, {
                record         : parked,
                mintAttemptId  : () => 'must-not-replace-attempt',
                mintKid        : () => 'must-not-replace-kid',
                generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
            });
            expect(result).toMatchObject({state: 'bound', attemptId, kid, originRunId: RUN_A});
            expect(mintCalls).toBe(1);
            expect(result.record.class9.current.consume.outcome).toBe('consumed');
        });
    });

    test('recovers lost reserve ack under a brand-new runId via originRecord without opening a new reservation', async () => {
        await withFixture(async fixture => {
            const
                attemptId = 'attempt-lost-ack',
                kid       = 'gen-lost-ack';
            await seedReservedOrigin(fixture, {attemptId, kid, reserveOutcome: 'dispatched'});
            const {record: recordB, recordPath: runBPath} = await createConsentedRecord(fixture, RUN_B);

            let   mintCalls = 0;
            const result    = await runProvisionInSetup(fixture, {
                record         : recordB,
                recordPath     : runBPath,
                mintAttemptId  : () => 'must-not-open-new-attempt',
                mintKid        : () => 'must-not-open-new-kid',
                generateKeyPair: () => { mintCalls++; return mintEd25519Base64Url(); }
            });

            expect(result).toMatchObject({state: 'bound', attemptId, kid, originRunId: RUN_A});
            expect(mintCalls).toBe(1);
            const persistedOrigin = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
            expect(persistedOrigin.class9.current.reserve.outcome).toBe('witnessed');
            expect(persistedOrigin.class9.current.consume.outcome).toBe('consumed');
            expect(JSON.parse(await fs.readFile(runBPath, 'utf8')).class9).toBeUndefined();
        });
    });

    test('interruption after generate dispatch before custody lands refuses custody-missing and never mints a replacement', async () => {
        await withFixture(async fixture => {
            const custodyPath    = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            const {originRecord} = await seedReservedOrigin(fixture, {
                attemptId      : 'attempt-gen-dispatch',
                kid            : 'gen-gen-dispatch',
                transformOrigin: base => ({
                    ...withReceipt(base, {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.accepted, inputDigest: 'env-1', acceptedAt: '2026-12-04T06:00:00.000Z', digest: 'd1', references: [fixture.layout.envFile]}),
                    history: [{retiredAt: '2026-12-04T06:00:01.000Z', reason: RETIRE_REASONS.inputChanged, recipeVersion: RECIPE_VERSION, target: base.target, effectId: EFFECT_IDS.writeEnv, receipt: {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.accepted, inputDigest: 'env-0', acceptedAt: '2026-12-04T05:59:00.000Z'}}]
                }),
                generate: {custodyPath, dispatchedAt: '2026-12-04T06:00:05.000Z', failureCode: null, fingerprint: null, outcome: 'dispatched', publicKey: null, stagedAt: null}
            });

            let   mintCalls = 0;
            const noMint    = () => { mintCalls++; return mintEd25519Base64Url(); };
            expect(await runProvisionInSetup(fixture, {record: originRecord, generateKeyPair: noMint}))
                .toMatchObject({state: 'refused', code: 'custody-missing', originRunId: RUN_A});

            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            const recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(runBPath, recordB, fixture.host);
            expect(await runProvisionInSetup(fixture, {record: recordB, recordPath: runBPath, generateKeyPair: noMint}))
                .toMatchObject({state: 'refused', code: 'custody-missing', originRunId: RUN_A});

            expect(mintCalls).toBe(0);
            const persistedOrigin = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
            expect(persistedOrigin.history).toHaveLength(1);
            expect(persistedOrigin.class9.current.generate.dispatchedAt).toBe('2026-12-04T06:00:05.000Z');
        });
    });

    test('interruption after custody lands, after staged, and after MC bind all recover under RUN_B without re-minting', async () => {
        const resumeWithRunB = async (fixture, message) => {
            const {record: recordB, recordPath: runBPath} = await createConsentedRecord(fixture, RUN_B);
            return runProvisionInSetup(fixture, {record: recordB, recordPath: runBPath, generateKeyPair: () => { throw new Error(message); }});
        };
        const stagedGenerate    = (custody, custodyPath) => ({custodyPath, dispatchedAt: '2026-12-04T06:00:05.000Z', failureCode: null, fingerprint: custody.fingerprint, outcome: 'staged', publicKey: custody.publicKey, stagedAt: '2026-12-04T06:00:06.000Z'});
        const dispatchedConsume = (expectedPreviousHead, intendedNextHead) => ({consumedAt: null, dispatchedAt: '2026-12-04T06:00:08.000Z', expectedPreviousHead, failureCode: null, intendedNextHead, outcome: 'dispatched', witnessedFingerprint: null, witnessedHead: null});

        // Sub-case A: custody landed on disk before generate.outcome = 'staged' persisted
        await withFixture(async fixtureA => {
            const custodyPath = path.join(fixtureA.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            const {custody}   = await seedReservedOrigin(fixtureA, {
                attemptId  : 'attempt-custody-landed',
                kid        : 'gen-custody-landed',
                withCustody: true,
                generate   : {custodyPath, dispatchedAt: '2026-12-04T06:00:05.000Z', failureCode: null, fingerprint: null, outcome: 'dispatched', publicKey: null, stagedAt: null}
            });
            const resA = await resumeWithRunB(fixtureA, 'must not re-mint when custody already landed');
            expect(resA).toMatchObject({state: 'bound', fingerprint: custody.fingerprint, kid: 'gen-custody-landed', originRunId: RUN_A});
            const persistedOriginA = JSON.parse(await fs.readFile(fixtureA.recordPath, 'utf8'));
            expect(persistedOriginA.class9.current.generate).toMatchObject({outcome: 'staged', fingerprint: custody.fingerprint});
            expect(persistedOriginA.class9.current.consume.outcome).toBe('consumed');
        });

        // Sub-case B: generate staged + consume dispatched before MC consumes trust
        await withFixture(async fixtureB => {
            let   boundHead = null;
            const {custody} = await seedReservedOrigin(fixtureB, {
                attemptId    : 'attempt-consume-dispatched',
                kid          : 'gen-consume-dispatched',
                withCustody  : true,
                buildSections: ({custody: c, custodyPath, reserved}) => {
                    boundHead = expectedBoundHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId: 'attempt-consume-dispatched', kid: 'gen-consume-dispatched', originRunId: RUN_A, fingerprint: c.fingerprint});
                    return {generate: stagedGenerate(c, custodyPath), consume: dispatchedConsume(reserved.head, boundHead)};
                }
            });
            const resB = await resumeWithRunB(fixtureB, 'must not re-mint when generate staged');
            expect(resB).toMatchObject({state: 'bound', fingerprint: custody.fingerprint, head: boundHead, originRunId: RUN_A});
            expect(JSON.parse(await fs.readFile(fixtureB.recordPath, 'utf8')).class9.current.consume.outcome).toBe('consumed');
        });

        // Sub-case C: MC already bound before host records consumed ack
        await withFixture(async fixtureC => {
            const {custody, custodyPath, boundBoot, boundWitness} = await seedReservedOrigin(fixtureC, {
                attemptId    : 'attempt-lost-consume-ack',
                kid          : 'gen-lost-consume-ack',
                withCustody  : true,
                withBoundMc  : true,
                buildSections: ({custody: c, custodyPath: cp, reserved, boundWitness: bw}) => ({generate: stagedGenerate(c, cp), consume: dispatchedConsume(reserved.head, bw.head)})
            });
            expect(boundWitness.state).toBe('bound');

            const resC = await resumeWithRunB(fixtureC, 'must not re-mint on lost consume ack');
            expect(resC).toMatchObject({state: 'bound', reconciled: true, fingerprint: custody.fingerprint, head: boundWitness.head, originRunId: RUN_A});
            expect(JSON.parse(await fs.readFile(fixtureC.recordPath, 'utf8')).class9.current.consume).toMatchObject({outcome: 'consumed', witnessedHead: boundWitness.head});

            const syncedEnv = parseEnvLines(await fs.readFile(fixtureC.layout.envFile, 'utf8'));
            expect(syncedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBoot);
            expect(syncedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(custodyPath);
        });
    });

    test('retireCurrentProof moves class9.current into readable class9.retired, and resuming against retired generation refuses generation-retired without minting', async () => {
        await withFixture(async fixture => {
            const record = await runSetupEffects(fixture, {
                createPlaneClient: null,
                publication      : {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => 'attempt-retire-1', mintKid: () => 'gen-retire-1'}
            });
            const retired = retireCurrentProof(record, {target, recipeVersion: RECIPE_VERSION + 1, reason: RETIRE_REASONS.versionChanged, now: fixture.host.now});

            expect(retired.class9.current).toBeNull();
            expect(retired.class9.retired).toHaveLength(1);
            expect(retired.class9.retired[0]).toMatchObject({attemptId: 'attempt-retire-1', kid: 'gen-retire-1', originRunId: RUN_A, previousRecipeVersion: RECIPE_VERSION, retiredReason: RETIRE_REASONS.versionChanged});
            expect(record.class9.current.attemptId).toBe('attempt-retire-1');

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
            expect(res).toMatchObject({state: 'refused', code: 'generation-retired', attemptId: 'attempt-retire-1', originRunId: RUN_A});
        });
    });

    test('fail-closed target, input, originRunId, and missing/unreadable origin record refusals with zero writes and zero mints', async () => {
        await withFixture(async fixture => {
            const baseArgs = {
                setupRoot        : fixture.setupRoot,
                record           : fixture.record,
                recordPath       : fixture.recordPath,
                secretsDir       : fixture.layout.secretsDir,
                host             : fixture.host,
                readLineage      : fixture.readLineage,
                applyVerifierBoot: async () => { throw new Error('must never apply boot on refusal'); },
                generateKeyPair  : () => { throw new Error('must never mint on refusal'); }
            };
            const expectRefused = async (overrides, expected) => {
                expect(await provisionFamilyPublicationTrust({...baseArgs, target, ...overrides})).toMatchObject({state: 'refused', ...expected});
            };

            await expectRefused({target: {...target, planeId: 'plane-b'}}, {code: 'target-mismatch'});
            await expectRefused({target: {...target, dataRoot: '/srv/other-root'}}, {code: 'target-mismatch'});
            await expectRefused({setupRoot: 'relative/setup'}, {code: 'provisioning-input-invalid'});
            await expectRefused({secretsDir: 'relative/secrets'}, {code: 'provisioning-input-invalid'});
            await expectRefused({issuer: ' bad-issuer'}, {code: 'provisioning-input-invalid'});
            await expectRefused({record: {...fixture.record, runId: 'not-a-uuid'}}, {code: 'provisioning-input-invalid'});

            const staleGenRecord = withClass9(fixture.record, {
                current: {attemptId: 'attempt-stale-gen', consume: null, generate: {outcome: 'staged', custodyPath: path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME)}, issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-stale-gen', originRunId: RUN_A, reserve: {outcome: 'witnessed'}, target: mcTarget},
                retired: []
            });
            await expectRefused({record: staleGenRecord}, {code: 'generation-lineage-missing', attemptId: 'attempt-stale-gen', originRunId: RUN_A});

            expect(await resolveOriginalProvisioningRun({setupRoot: fixture.setupRoot, currentRecord: fixture.record, currentRecordPath: fixture.recordPath, planeLineage: {reservation: {originRunId: 'not-a-uuid'}}, target, fsModule: fs}))
                .toMatchObject({state: 'refused', code: 'origin-run-invalid', originRunId: 'not-a-uuid'});

            const reserveBoot = buildReservationBootDescriptor({attemptId: 'attempt-missing-origin', issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-missing-origin', originRunId: RUN_A, target: mcTarget});
            consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);

            const runBPath = setupRecordPath(fixture.setupRoot, RUN_B);
            const recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(runBPath, recordB, fixture.host);

            await fs.rm(fixture.recordPath);
            await expectRefused({record: recordB, recordPath: runBPath}, {code: 'origin-record-missing', originRunId: RUN_A});

            await fs.writeFile(fixture.recordPath, '{not valid json', {mode: 0o600});
            await expectRefused({record: recordB, recordPath: runBPath}, {code: 'origin-record-unreadable', originRunId: RUN_A});

            const foreignRecord = createSetupRecord({runId: RUN_A, target: {planeId: 'plane-other', dataRoot: '/srv/other'}, recipeVersion: RECIPE_VERSION, now: fixture.host.now});
            await persistSetupRecord(fixture.recordPath, foreignRecord, fixture.host);
            await expectRefused({record: recordB, recordPath: runBPath}, {code: 'origin-record-target-mismatch', originRunId: RUN_A});
        });
    });

    test('private custody fail-closed checks (missing, corrupt, wrong target/issuer/kid/fingerprint, exposed 0o644/0o755 modes, symlink)', async () => {
        await withFixture(async fixture => {
            const
                custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                kid         = 'gen-custody-1',
                privKey     = mintEd25519Base64Url(),
                otherSpki   = deriveEd25519Spki(mintEd25519Base64Url()),
                inspect     = (overrides = {}) => inspectPrivateCustodyFile({filePath: custodyPath, expectedTarget: mcTarget, expectedIssuer: DEFAULT_PUBLICATION_ISSUER, expectedKid: kid, ...overrides});

            expect(inspect()).toMatchObject({state: 'missing', code: 'custody-missing'});
            expect(writeCustody(custodyPath, kid, privKey).state).toBe('valid');

            expect(inspect({expectedFingerprint: otherSpki.fingerprint})).toMatchObject({state: 'mismatch', code: 'custody-fingerprint-mismatch'});
            expect(inspect({expectedTarget: {planeId: 'plane-b', dataRoot: target.dataRoot}})).toMatchObject({state: 'mismatch', code: 'custody-target-mismatch'});
            expect(inspect({expectedIssuer: 'other-issuer'})).toMatchObject({state: 'mismatch', code: 'custody-issuer-mismatch'});
            expect(inspect({expectedKid: 'gen-other'})).toMatchObject({state: 'mismatch', code: 'custody-kid-mismatch'});

            await fs.chmod(custodyPath, 0o644);
            expect(inspect()).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
            await fs.chmod(custodyPath, 0o600);

            await fs.chmod(fixture.layout.secretsDir, 0o755);
            expect(inspect()).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
            await fs.chmod(fixture.layout.secretsDir, 0o700);

            await fs.writeFile(custodyPath, '{not-json', {mode: 0o600});
            expect(inspect()).toMatchObject({state: 'invalid', code: 'custody-invalid'});

            const linkTarget = path.join(fixture.root, 'outside-custody.json');
            writeCustody(linkTarget, kid, privKey);
            await fs.rm(custodyPath);
            await fs.symlink(linkTarget, custodyPath);
            expect(inspect()).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
        });
    });

    test('restore fence in real SQLite MC blocks provisioning with fenced status without clearing fence or minting', async () => {
        await withFixture(async fixture => {
            const reserveBoot = buildReservationBootDescriptor({attemptId: 'attempt-fence-1', issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-fence-1', originRunId: RUN_A, target: mcTarget});
            consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);
            fixture.db.transaction(() => fenceIdentityPublication(fixture.db, {...mcTarget, operation: 'fixture-restore', source: 'fixture', at: 100})).immediate();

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
        });
    });

    test('real Compose overlay passes mount verification and negative leaks/missing phase-1 defaults fail closed', async () => {
        const composeText = await fs.readFile(composeOverlay, 'utf8');
        expect(verifyComposePublicationMounts({composeText})).toEqual({problems: [], valid: true});

        const mutations = [
            composeText.replace('      NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}\n    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n', '      NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}\n    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n      - fleet-identity-publication-signer\n'),
            composeText.replace('NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}', 'NEO_IDENTITY_PUBLICATION_BOOT: ${NEO_IDENTITY_PUBLICATION_BOOT:-null}\n      NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: /run/secrets/fleet-identity-publication-signer'),
            composeText.replace('    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n    # N=1 tenant bootstrap', '    secrets:\n      - mcp-auth-token\n      - gemini-api-key\n      - fleet-identity-publication-signer\n    # N=1 tenant bootstrap'),
            composeText.replace('      - *host-edge-state-bind\n', '      - *host-edge-state-bind\n      - ./secrets/fleet-identity-publication-signer.json:/tmp/leak:ro\n'),
            composeText.replace('${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE:-/dev/null}', '${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE}'),
            composeText.replace('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: ${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE:-}', 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: /run/secrets/fleet-identity-publication-signer')
        ];

        for (const mutated of mutations) expect(verifyComposePublicationMounts({composeText: mutated}).valid).toBe(false);
        expect(verifyComposePublicationMounts({composeText: mutations[0]}).problems.join('\n')).toContain('mc-server');
    });

    test('recipe asks zero extra credential questions, setupRunRecord rejects privateKey fields, and planeWitnessClient.publicationLineage calls get_identity_publication_lineage', async () => {
        expect(RECIPE_STEPS.filter(step => step.answer === 'file').map(step => step.id)).toEqual(['plane-credential', 'provider-key']);

        const record = createSetupRecord({runId: RUN_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW});
        expect(() => withClass9(record, {current: {generate: {privateKey: 'secret-bytes'}}, retired: []})).toThrow(/forbidden secret material/);
        expect(describeRecordProblem({...record, class9: {current: {nested: {privateKey: 'secret-bytes'}}, retired: []}})).toBe('class9 contains forbidden secret material');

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

test.describe('familyPublicationProvisioning containment, preservation, and concurrency', () => {
    test('effect-gate containment stops cleanly on blocked earlier effect, failed compose-up, and blocked verify gates with zero publication writes or key generation', async () => {
        const expectBlockedGate = async (fixture, opts, expectedReportToken, expectedComposeLen = 0) => {
            const
                custodyPath           = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                reports               = [],
                {counts, publication} = makeCountedPublication(fixture),
                result                = await runSetupEffects(fixture, {report: msg => reports.push(msg), publication, ...opts});

            expect(reports).toHaveLength(1);
            expect(reports[0]).toContain(expectedReportToken);
            expect(counts.read).toBe(0);
            expect(counts.mint).toBe(0);
            expect(fixture.composeLog).toHaveLength(expectedComposeLen);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            return result;
        };

        // Sub-case (a1): compose-up selected while write-env is pending
        await withFixture(async fixture => {
            const reports      = [];
            const afterSecrets = await runSetupEffects(fixture, {effectIds: [EFFECT_IDS.writeSecrets], report: msg => reports.push(msg), createPlaneClient: null});
            expect(reports).toEqual([]);
            expect(fsSync.existsSync(fixture.layout.envFile)).toBe(false);

            const afterComposeOnly = await expectBlockedGate(fixture, {record: afterSecrets, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null}, EFFECT_IDS.writeEnv, 0);
            expect(fsSync.existsSync(fixture.layout.envFile)).toBe(false);
            expect(afterComposeOnly.class9).toBeUndefined();
        });

        // Sub-case (a2): write-secrets is reconcile-required
        await withFixture(async fixture => {
            const interrupted = withReceipt(fixture.record, {effectId: EFFECT_IDS.writeSecrets, outcome: RECEIPT_OUTCOMES.pending, inputDigest: 'pending-secrets-digest', attemptedAt: '2026-12-04T06:00:00.000Z'});
            await persistSetupRecord(fixture.recordPath, interrupted, fixture.host);
            const evalReconcile = await fixture.evaluateHost(interrupted);
            expect(evalReconcile.steps.find(s => s.id === EFFECT_IDS.writeSecrets).status).toBe(STEP_STATUSES.reconcileRequired);

            await expectBlockedGate(fixture, {record: interrupted, evaluation: evalReconcile, createPlaneClient: null}, EFFECT_IDS.writeSecrets, 0);
            expect(fsSync.existsSync(fixture.layout.envFile)).toBe(false);
        });

        // Sub-case (b): compose-up fails -> zero later publication writes/mint/compose
        await withFixture(async fixture => {
            const custodyPath               = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            let   composeAttempts           = 0;
            let   readCallsAtComposeAttempt = 0;
            const {counts, publication}     = makeCountedPublication(fixture);
            const failingHost               = createHost({
                fsModule: fixture.host.fsModule,
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                now     : fixture.host.now,
                run     : async (command, args, options) => {
                    if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                        composeAttempts++;
                        readCallsAtComposeAttempt = counts.read;
                        throw new Error('simulated docker compose up failure');
                    }
                    return fixture.host.run(command, args, options);
                }
            });

            const res = await runSetupEffects(fixture, {host: failingHost, createPlaneClient: null, publication});
            expect(findReceipt(res, EFFECT_IDS.composeUp)?.outcome).toBe(RECEIPT_OUTCOMES.failed);
            expect(composeAttempts).toBe(1);
            expect(counts.read).toBe(1);
            expect(counts.read - readCallsAtComposeAttempt).toBe(0);
            expect(counts.mint).toBe(0);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            expect(await fs.readFile(fixture.layout.envFile, 'utf8')).not.toContain('NEO_IDENTITY_PUBLICATION_BOOT');
            expect(res.class9).toBeUndefined();
        });

        // Sub-case (c1 & c2): verify selected when register-forge is pending, or served-plane is not ok
        await withFixture(async fixture => {
            let rec = await runSetupEffects(fixture, {effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp], createPlaneClient: null});
            expect(fixture.composeLog).toHaveLength(1);

            const evalForgePending = await fixture.evaluateHost(rec);
            expect(evalForgePending.steps.find(s => s.id === EFFECT_IDS.registerForge).status).toBe(STEP_STATUSES.pending);
            rec = await expectBlockedGate(fixture, {record: rec, evaluation: evalForgePending, effectIds: [EFFECT_IDS.verify]}, EFFECT_IDS.registerForge, 1);

            rec = await runSetupEffects(fixture, {record: rec, effectIds: [EFFECT_IDS.registerForge], createPlaneClient: null});
            const evalServedFailed = await makeObservers(fixture, {
                probe      : async () => ({host: {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'}, guest: null, observed: {}, runningPlane: {project: fixture.layout.composeProject}}),
                healthcheck: async () => null
            }).evaluate(rec);
            expect(evalServedFailed.steps.find(s => s.id === EFFECT_IDS.registerForge).status).toBe(STEP_STATUSES.ok);
            expect(evalServedFailed.steps.find(s => s.id === 'served-plane').status).toBe(STEP_STATUSES.failed);
            await expectBlockedGate(fixture, {record: rec, evaluation: evalServedFailed, effectIds: [EFFECT_IDS.verify]}, 'served-plane', 1);
        });
    });

    test('preserves bound .env byte-for-byte and refuses before write-env/compose-up on missing/mismatched custody or malformed carrier, returning absent only on genuine first provisioning', async () => {
        await withFixture(async fixture => {
            const custodyPath = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            expect(inspectPreservedPublicationEnv({envFile: fixture.layout.envFile, target, secretsDir: fixture.layout.secretsDir, record: fixture.record}))
                .toEqual({code: null, env: null, reason: null, state: 'absent'});

            const boundRecord = await runSetupEffects(fixture, {
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => 'attempt-preserve-1', mintKid: () => 'gen-preserve-1'}
            });
            expect(boundRecord.class9.current.consume.outcome).toBe('consumed');

            const
                boundEnvBytes                           = await fs.readFile(fixture.layout.envFile),
                custodyBackup                           = await fs.readFile(custodyPath),
                composeCount0                           = fixture.composeLog.length,
                {record: recordB, recordPath: runBPath} = await createConsentedRecord(fixture, RUN_B, {preset: 'local-full'});

            const runBlockedB = async expectedBytes => {
                const reports               = [];
                const {counts, publication} = makeCountedPublication(fixture);
                await runSetupEffects(fixture, {record: recordB, recordPath: runBPath, report: msg => reports.push(msg), publication});
                expect(reports).toHaveLength(1);
                expect((await fs.readFile(fixture.layout.envFile)).equals(expectedBytes)).toBe(true);
                expect(fixture.composeLog).toHaveLength(composeCount0);
                expect(counts.mint).toBe(0);
                expect(counts.read).toBe(0);
                return reports[0];
            };

            await fs.rm(custodyPath);
            expect(await runBlockedB(boundEnvBytes)).toContain('custody-missing');

            writeCustody(custodyPath, 'gen-preserve-1');
            expect(await runBlockedB(boundEnvBytes)).toContain('custody-fingerprint-mismatch');

            await fs.writeFile(custodyPath, custodyBackup, {mode: 0o600});
            const malformedText  = boundEnvBytes.toString('utf8').replace(/^NEO_IDENTITY_PUBLICATION_BOOT=.*$/m, 'NEO_IDENTITY_PUBLICATION_BOOT={not-valid-json');
            const malformedBytes = Buffer.from(malformedText, 'utf8');
            await fs.writeFile(fixture.layout.envFile, malformedText, {mode: 0o600});

            expect(inspectPreservedPublicationEnv({envFile: fixture.layout.envFile, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toMatchObject({state: 'refused', code: 'carrier-publication-malformed', env: null});
            expect(await runBlockedB(malformedBytes)).toContain('carrier-publication-malformed');

            await fs.writeFile(fixture.layout.envFile, `NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=${custodyPath}\nNEO_IDENTITY_PUBLICATION_BOOT=null\n`, {mode: 0o600});
            expect(inspectPreservedPublicationEnv({envFile: fixture.layout.envFile, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toMatchObject({state: 'refused', code: 'carrier-publication-malformed', env: null});

            await fs.writeFile(fixture.layout.envFile, 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE=\nNEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=/dev/null\nNEO_IDENTITY_PUBLICATION_BOOT=null\n', {mode: 0o600});
            expect(inspectPreservedPublicationEnv({envFile: fixture.layout.envFile, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toMatchObject({state: 'refused', code: 'carrier-missing-with-existing-custody', env: null});
            await fs.rm(custodyPath);
            expect(inspectPreservedPublicationEnv({envFile: fixture.layout.envFile, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toEqual({code: null, env: null, reason: null, state: 'absent'});
        });
    });

    test('normal fresh-run update settles write-env and compose-up to ok through productionObservers + evaluateRecipe and verifies fresh consumed-generation agreement (with negative mismatch control)', async () => {
        await withBoundFixture(async ({fixture, custodyPath, envPath}) => {
            const
                boundEnvBefore                          = parseEnvLines(await fs.readFile(envPath, 'utf8')),
                boundBootBefore                         = boundEnvBefore.NEO_IDENTITY_PUBLICATION_BOOT,
                boundSignerHost                         = boundEnvBefore.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE,
                {record: recordB, recordPath: runBPath} = await createConsentedRecord(fixture, RUN_B, {desktopWake: 'enabled'}),
                {observers, evaluate: evaluateReal}     = makeObservers(fixture, {healthcheck: async () => ({plane: {id: target.planeId, dataRoot: target.dataRoot}, status: 'healthy'})}),
                reportsB                                = [];

            const updatedB = await runSetupEffects(fixture, {
                record     : recordB,
                recordPath : runBPath,
                evaluate   : evaluateReal,
                effectIds  : [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp],
                report     : msg => reportsB.push(msg),
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: () => { throw new Error('normal update must never re-mint bound trust'); }}
            });
            expect(reportsB).toEqual([]);

            const
                settledEval  = await evaluateReal(updatedB),
                writeEnvStep = settledEval.steps.find(s => s.id === EFFECT_IDS.writeEnv),
                composeStep  = settledEval.steps.find(s => s.id === EFFECT_IDS.composeUp),
                writeEnvObs  = await observers.envCarrier(target, {record: updatedB}),
                composeObs   = await observers.runningPlane(target, {record: updatedB});

            expect(writeEnvStep).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(writeEnvStep.earlierInput).toBeUndefined();
            expect(composeStep).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(composeStep.earlierInput).toBeUndefined();
            expect(findReceipt(updatedB, EFFECT_IDS.writeEnv).inputKey).toBe(writeEnvObs.inputKey);
            expect(findReceipt(updatedB, EFFECT_IDS.composeUp).inputKey).toBe(composeObs.inputKey);

            const envAfterRunB = parseEnvLines(await fs.readFile(envPath, 'utf8'));
            expectBoundEnv(envAfterRunB, boundBootBefore, boundSignerHost);
            expect(envAfterRunB.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR).toBe(path.join(fixture.stateRoot, 'wake-receiver', 'records'));

            const staleCarrierText = (await fs.readFile(envPath, 'utf8'))
                .split(/\r?\n/)
                .filter(line => !line.startsWith('NEO_IDENTITY_PUBLICATION_BOOT=') && !line.startsWith('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=') && !line.startsWith('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE='))
                .join('\n');
            await fs.writeFile(envPath, staleCarrierText, {mode: 0o600});

            const liveBound         = await fixture.readLineage();
            let   lineageCall       = 0;
            const mismatchedSyncRes = await runProvisionInSetup(fixture, {
                record         : updatedB,
                recordPath     : runBPath,
                readLineage    : async () => ++lineageCall === 1 ? liveBound : {...liveBound, reservation: {...liveBound.reservation, kid: 'gen-stale-mismatch'}},
                generateKeyPair: () => { throw new Error('sync must not mint'); }
            });
            expect(lineageCall).toBe(2);
            expect(mismatchedSyncRes).toMatchObject({state: 'refused', code: 'bound-sync-witness-mismatch'});

            await fs.writeFile(envPath, staleCarrierText, {mode: 0o600});
            const syncedRes = await runProvisionInSetup(fixture, {record: updatedB, recordPath: runBPath, readLineage: async () => liveBound, generateKeyPair: () => { throw new Error('sync must not mint'); }});
            expect(syncedRes).toMatchObject({state: 'bound', kid: 'gen-settle-1', head: liveBound.head, fingerprint: liveBound.fingerprint});
            expect(fsSync.existsSync(custodyPath)).toBe(true);
            expect(parseEnvLines(await fs.readFile(envPath, 'utf8')).NEO_IDENTITY_PUBLICATION_BOOT).toBe(boundBootBefore);
        }, {attemptId: 'attempt-settle-1', kid: 'gen-settle-1'});
    });

    test('writePrivateCustodyFile refuses overwrite with custody-already-exists and concurrent RUN_B/RUN_C recovery serializes create-once to 1 generation, 1 dispatch, and identical bound state', async () => {
        // Part (a): Direct writePrivateCustodyFile non-overwrite check
        await withFixture(async fixtureA => {
            const custodyPath = path.join(fixtureA.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME);
            expect(writeCustody(custodyPath, 'gen-direct-1').state).toBe('valid');

            const beforeBytes = await fs.readFile(custodyPath);
            let   caught      = null;
            try { writeCustody(custodyPath, 'gen-direct-1'); }
            catch (error) { caught = error; }
            expect(caught?.code).toBe('custody-already-exists');
            expect((await fs.readFile(custodyPath)).equals(beforeBytes)).toBe(true);
            expect(await fs.readdir(fixtureA.layout.secretsDir)).toEqual([PUBLICATION_SIGNER_SECRET_NAME]);
        });

        // Part (b): Concurrent recovery across RUN_B and RUN_C from RUN_A reservation
        await withFixture(async fixtureB => {
            const attemptId     = 'attempt-concurrent-1';
            const kid           = 'gen-concurrent-1';
            const {custodyPath} = await seedReservedOrigin(fixtureB, {attemptId, kid});

            const
                runBPath = setupRecordPath(fixtureB.setupRoot, RUN_B),
                runCPath = setupRecordPath(fixtureB.setupRoot, RUN_C),
                recordB  = createSetupRecord({runId: RUN_B, target, recipeVersion: RECIPE_VERSION, now: fixtureB.host.now}),
                recordC  = createSetupRecord({runId: RUN_C, target, recipeVersion: RECIPE_VERSION, now: fixtureB.host.now});
            await persistSetupRecord(runBPath, recordB, fixtureB.host);
            await persistSetupRecord(runCPath, recordC, fixtureB.host);

            let   generateDispatches = 0;
            let   mintCalls          = 0;
            let   winnerCustodyBytes = null;
            const spyHost            = createSpiedHost(fixtureB.host, {originRecordPath: fixtureB.recordPath, onOriginDispatch: () => { generateDispatches++; }});
            const delayedMint        = async () => { mintCalls++; await new Promise(resolve => setTimeout(resolve, 40)); return mintEd25519Base64Url(); };
            const applyVerifierBoot  = async ({bootJson}) => {
                consumeIdentityPublicationBoot(fixtureB.db, bootJson, mcTarget);
                fixtureB.setBootText(bootJson);
                if (!winnerCustodyBytes && fsSync.existsSync(custodyPath)) winnerCustodyBytes = await fs.readFile(custodyPath);
                return {};
            };

            const [resB, resC] = await Promise.all([
                provisionFamilyPublicationTrust({setupRoot: fixtureB.setupRoot, record: recordB, recordPath: runBPath, target, secretsDir: fixtureB.layout.secretsDir, host: spyHost, readLineage: fixtureB.readLineage, applyVerifierBoot, generateKeyPair: delayedMint}),
                provisionFamilyPublicationTrust({setupRoot: fixtureB.setupRoot, record: recordC, recordPath: runCPath, target, secretsDir: fixtureB.layout.secretsDir, host: spyHost, readLineage: fixtureB.readLineage, applyVerifierBoot, generateKeyPair: delayedMint})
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
        });
    });

    test('verify-only selection runs read-only on an unprovisioned ready plane, and compose-up without write-env never writes .env or provisions', async () => {
        const runIsolatedEnvCheck = async (fixture, {record, evaluation, effectId, createPlaneClient, expectedComposeDelta, expectedEnvDelta, expectedReads}) => {
            const
                custodyPath      = path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME),
                envPath          = path.resolve(fixture.layout.envFile),
                envBytesBefore   = await fs.readFile(envPath),
                envLogLenBefore  = fixture.envLog.length,
                composeLenBefore = fixture.composeLog.length,
                reports          = [];
            let   envWriteCalls         = 0;
            const {counts, publication} = makeCountedPublication(fixture);

            const after = await runSetupEffects(fixture, {
                record,
                host     : createSpiedHost(fixture.host, {envPath, onEnvWrite: () => { envWriteCalls++; }}),
                evaluation,
                effectIds: [effectId],
                report   : msg => reports.push(msg),
                createPlaneClient,
                publication
            });

            expect(reports).toEqual([]);
            expect(findReceipt(after, effectId)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(envWriteCalls).toBe(0);
            expect(counts.mint).toBe(0);
            if (expectedReads !== undefined) expect(counts.read).toBe(expectedReads);
            expect(fixture.envLog).toHaveLength(envLogLenBefore + expectedEnvDelta);
            expect(fixture.composeLog).toHaveLength(composeLenBefore + expectedComposeDelta);
            expect((await fs.readFile(envPath)).equals(envBytesBefore)).toBe(true);
            expect(fsSync.existsSync(custodyPath)).toBe(false);
            expect(after.class9).toBeUndefined();
        };

        // Sub-case (a): effectIds: [verify] on an unprovisioned ready plane runs read-only
        await withFixture(async fixture => {
            const readyRecord = await runSetupEffects(fixture, {effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge], createPlaneClient: null});
            expect(fixture.composeLog).toHaveLength(1);
            expect(readyRecord.class9).toBeUndefined();
            expect(fsSync.existsSync(path.join(fixture.layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME))).toBe(false);

            const readyEval = await fixture.evaluateHost(readyRecord);
            for (const stepId of [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge, 'served-plane', 'validation']) {
                expect(readyEval.steps.find(s => s.id === stepId)?.status).toBe(STEP_STATUSES.ok);
            }
            await runIsolatedEnvCheck(fixture, {record: readyRecord, evaluation: readyEval, effectId: EFFECT_IDS.verify, createPlaneClient: fixture.planeClientFactory, expectedComposeDelta: 0, expectedEnvDelta: 0, expectedReads: 0});
        });

        // Sub-case (b): effectIds: [compose-up] without write-env never mutates .env or runs provisioning
        await withFixture(async fixture => {
            const preCompose = await runSetupEffects(fixture, {effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv], createPlaneClient: null});
            await runIsolatedEnvCheck(fixture, {record: preCompose, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 1, expectedEnvDelta: 1, expectedReads: 1});
            expect(fixture.composeLog[0].bootText).toBeNull();
        });
    });

    test('fresh run after lost .env refuses before write-env and compose-up across custody-present, bound-lineage, and running-plane-unavailable cases', async () => {
        await withBoundFixture(async ({fixture, custodyPath, envPath}) => {
            await fs.rm(envPath);
            const
                composeLen0                             = fixture.composeLog.length,
                {record: recordB, recordPath: runBPath} = await createConsentedRecord(fixture, RUN_B);
            let   envWriteCalls = 0;
            const spyHost       = createSpiedHost(fixture.host, {envPath, onEnvWrite: () => { envWriteCalls++; }});

            const expectLostEnvRefusal = async ({readLineage = fixture.readLineage, evaluation, evaluate, expectedReportToken, expectedReads}) => {
                const
                    reports               = [],
                    {counts, publication} = makeCountedPublication(fixture, {readLineage}),
                    res                   = await runSetupEffects(fixture, {record: recordB, recordPath: runBPath, host: spyHost, evaluation, evaluate, report: msg => reports.push(msg), publication});
                expect(reports).toHaveLength(1);
                expect(reports[0]).toContain(expectedReportToken);
                expect(envWriteCalls).toBe(0);
                expect(fsSync.existsSync(envPath)).toBe(false);
                expect(fixture.composeLog).toHaveLength(composeLen0);
                expect(counts.mint).toBe(0);
                expect(counts.read).toBe(expectedReads);
                expect(findReceipt(res, EFFECT_IDS.writeEnv)).toBeNull();
                expect(findReceipt(res, EFFECT_IDS.composeUp)).toBeNull();
            };

            // (a) .env deleted while private custody still exists on disk
            expect(inspectPreservedPublicationEnv({envFile: envPath, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toMatchObject({state: 'refused', code: 'carrier-missing-with-existing-custody', env: null});
            await expectLostEnvRefusal({expectedReportToken: 'carrier-missing-with-existing-custody', expectedReads: 0});

            // (b) Both .env and custody deleted while live plane lineage reports bound
            await fs.rm(custodyPath);
            expect(inspectPreservedPublicationEnv({envFile: envPath, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toEqual({code: null, env: null, reason: null, state: 'absent'});
            await expectLostEnvRefusal({expectedReportToken: 'bound', expectedReads: 1});

            // (c) Both .env and custody deleted while running compose stack is up and readLineage is unavailable
            const evaluateC = makeObservers(fixture, {
                host       : spyHost,
                probe      : async () => ({host: {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'}, guest: null, observed: {}, runningPlane: {project: fixture.layout.composeProject}}),
                healthcheck: async () => { throw COLD; }
            }).evaluate;
            const evalC = await evaluateC(recordB);
            expect(evalC.steps.find(s => s.id === EFFECT_IDS.composeUp)?.observed?.present).toBe(true);
            expect(evalC.steps.find(s => s.id === 'served-plane')?.status).toBe(STEP_STATUSES.unknown);

            await expectLostEnvRefusal({
                readLineage        : async () => ({state: 'unavailable', target: mcTarget, code: 'plane-lineage-unavailable'}),
                evaluation         : evalC,
                evaluate           : evaluateC,
                expectedReportToken: 'plane-lineage-unavailable',
                expectedReads      : 1
            });
        }, {attemptId: 'attempt-lost-env', kid: 'gen-lost-env'});
    });

    test('fileLease stale dead-PID reclaim, ownership-safe release, and real two-OS-process concurrent recovery converge once', async () => {
        // Part (a): Stale dead-PID lease reclaim + live-holder serialization using fileLease.mjs holder JSON
        await withTempDir('lock-race-', async raceRoot => {
            const lockPath = await writeStaleLease(raceRoot, {pid: 999999, owner: 'class9-provisioning', ownerToken: 'dead0000-0000-4000-8000-000000001111'});

            let   active             = 0;
            let   maxActive          = 0;
            let   firstToken         = null;
            let   secondToken        = null;
            let   firstSawOwnAtExit  = false;
            let   firstExited        = false;
            let   resolveFirstInside = null;
            const firstInsidePromise = new Promise(resolve => { resolveFirstInside = resolve; });

            const caller1 = withProvisioningLock({setupRoot: raceRoot, target: mcTarget, staleMs: 1000, timeoutMs: 5000, pid: 11111, isAlive: p => p === 11111 || p === 22222}, async ({token}) => {
                active++;
                maxActive  = Math.max(maxActive, active);
                firstToken = token;
                resolveFirstInside();
                await new Promise(resolve => setTimeout(resolve, 80));
                const onDisk = JSON.parse(await fs.readFile(lockPath, 'utf8'));
                firstSawOwnAtExit = onDisk.ownerToken === token && onDisk.pid === 11111 && onDisk.owner === 'class9-provisioning';
                firstExited       = true;
                active--;
                return 'first-done';
            });

            await firstInsidePromise;

            const caller2 = withProvisioningLock({setupRoot: raceRoot, target: mcTarget, staleMs: 1000, timeoutMs: 5000, pid: 22222, isAlive: p => p === 11111 || p === 22222}, async ({token}) => {
                active++;
                maxActive   = Math.max(maxActive, active);
                secondToken = token;
                expect(firstExited).toBe(true);
                active--;
                return 'second-done';
            });

            const [res1, res2] = await Promise.all([caller1, caller2]);
            expect([res1, res2]).toEqual(['first-done', 'second-done']);
            expect(firstToken).toBeTruthy();
            expect(secondToken).toBeTruthy();
            expect(firstToken).not.toBe('dead0000-0000-4000-8000-000000001111');
            expect(secondToken).not.toBe(firstToken);
            expect(firstSawOwnAtExit).toBe(true);
            expect(maxActive).toBe(1);
            expect(fsSync.existsSync(lockPath)).toBe(false);
        });

        // Part (b): Ownership-safe release leaves another valid fileLease holder intact
        await withTempDir('lock-release-', async releaseRoot => {
            const
                lockPath  = class9LockPath(releaseRoot),
                nowIso    = new Date().toISOString(),
                successor = {pid: 424242, owner: 'other', ownerToken: 'aaaa0000-0000-4000-8000-000000002222', startedAt: nowIso, lastPulse: nowIso};

            await withProvisioningLock({
                setupRoot      : releaseRoot,
                target         : mcTarget,
                pid            : 11111,
                isAlive        : () => true,
                onBeforeRelease: async () => {
                    await fs.unlink(lockPath);
                    await fs.writeFile(lockPath, JSON.stringify(successor), {mode: 0o600});
                }
            }, async () => 'done');

            expect(fsSync.existsSync(lockPath)).toBe(true);
            expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject(successor);
        });

        // Part (c): Real two-OS-process concurrent recovery over a pre-seeded stale dead-PID fileLease and shared reservation
        await withTempDir('two-proc-', async procRoot => {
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
                attemptId        = 'attempt-two-proc',
                kid              = 'gen-two-proc';

            await fs.mkdir(setupRoot, {recursive: true, mode: 0o700});
            await fs.mkdir(secretsDir, {recursive: true, mode: 0o700});

            const db = new Database(dbPath);
            db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL); CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);');
            const reserveBoot = buildReservationBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId: RUN_A, target: mcTarget});
            const reserved    = consumeIdentityPublicationBoot(db, reserveBoot, mcTarget);
            db.close();
            await fs.writeFile(bootPath, reserveBoot, 'utf8');

            const
                host         = createHost({fsModule: fs, platform: () => 'darwin', uid: () => process.getuid(), now: () => NOW}),
                originRecord = withClass9(createSetupRecord({runId: RUN_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), makeClass9Section({attemptId, kid, reservedHead: reserved.head}));
            await persistSetupRecord(originRecordPath, originRecord, host);
            await persistSetupRecord(runProcAPath, createSetupRecord({runId: RUN_PROC_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), host);
            await persistSetupRecord(runProcBPath, createSetupRecord({runId: RUN_PROC_B, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), host);

            await writeStaleLease(setupRoot, {pid: 999999, owner: 'class9-provisioning', ownerToken: 'dead0000-0000-4000-8000-000000009999'});

            const cfg          = {setupRoot, secretsDir, dbPath, bootPath, eventsPath, goPath, originRecordPath, target, mcTarget, custodyPath};
            const workerSource = `
import Database from ${JSON.stringify(path.join(brainRoot, 'node_modules/better-sqlite3/lib/index.js'))};
import {createHash, generateKeyPairSync} from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const load = rel => import(pathToFileURL(path.join(${JSON.stringify(brainRoot)}, rel)).href);
const {provisionFamilyPublicationTrust} = await load('ai/services/fleet/familyPublicationProvisioning.mjs');
const {createHost} = await load('ai/services/fleet/hostEffects.mjs');
const {readSetupRecord} = await load('ai/services/fleet/setupRunRecord.mjs');
const {consumeIdentityPublicationBoot, readIdentityPublicationLineage} = await load('ai/services/memory-core/helpers/identityPublicationLineage.mjs');

const [runId, recordPath, readyPath] = process.argv.slice(2);
const cfg      = ${JSON.stringify(cfg)};
const logEvent = payload => fsSync.appendFileSync(cfg.eventsPath, JSON.stringify({pid: process.pid, runId, ...payload}) + '\\n', 'utf8');
const db       = new Database(cfg.dbPath);
db.pragma('busy_timeout = 5000');

const host = createHost({
    fsModule: {
        ...fs,
        rename: async (src, dst) => {
            if (path.resolve(dst) === path.resolve(cfg.originRecordPath)) {
                const snapshot = JSON.parse(await fs.readFile(src, 'utf8'));
                if (snapshot?.class9?.current?.generate?.outcome === 'dispatched') logEvent({event: 'dispatch'});
            }
            return fs.rename(src, dst);
        }
    },
    platform: () => 'darwin',
    uid     : () => process.getuid(),
    now     : () => Date.now()
});

const loaded = await readSetupRecord(recordPath, {fsModule: fs});
fsSync.writeFileSync(readyPath, String(process.pid), 'utf8');
while (!fsSync.existsSync(cfg.goPath)) await new Promise(resolve => setTimeout(resolve, 10));

const result = await provisionFamilyPublicationTrust({
    setupRoot  : cfg.setupRoot,
    record     : loaded.record,
    recordPath,
    target     : cfg.target,
    secretsDir : cfg.secretsDir,
    host,
    readLineage: () => readIdentityPublicationLineage(db, fsSync.existsSync(cfg.bootPath) ? fsSync.readFileSync(cfg.bootPath, 'utf8') : null, cfg.mcTarget),
    applyVerifierBoot: async ({bootJson}) => {
        consumeIdentityPublicationBoot(db, bootJson, cfg.mcTarget);
        const tmpBoot = cfg.bootPath + '.tmp-' + process.pid;
        fsSync.writeFileSync(tmpBoot, bootJson, 'utf8');
        fsSync.renameSync(tmpBoot, cfg.bootPath);
        const custodySha256 = fsSync.existsSync(cfg.custodyPath) ? createHash('sha256').update(fsSync.readFileSync(cfg.custodyPath)).digest('hex') : null;
        logEvent({event: 'applyVerifierBoot', custodySha256});
        return {};
    },
    generateKeyPair: async () => {
        logEvent({event: 'generateKeyPair'});
        await new Promise(resolve => setTimeout(resolve, 60));
        return generateKeyPairSync('ed25519').privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
    }
});

db.close();
process.stdout.write(JSON.stringify({pid: process.pid, runId, result}) + '\\n');
`;
            await fs.writeFile(workerPath, workerSource, 'utf8');

            const
                readyA   = path.join(procRoot, 'ready-a.flag'),
                readyB   = path.join(procRoot, 'ready-b.flag'),
                runChild = (runId, recordPath, readyPath) => new Promise((resolve, reject) => {
                    const child  = spawn(process.execPath, [workerPath, runId, recordPath, readyPath], {cwd: brainRoot, stdio: ['ignore', 'pipe', 'pipe']});
                    let   stdout = '';
                    let   stderr = '';
                    child.stdout.on('data', chunk => { stdout += chunk; });
                    child.stderr.on('data', chunk => { stderr += chunk; });
                    child.on('error', reject);
                    child.on('close', code => resolve({code, stdout, stderr}));
                });

            const [procAPromise, procBPromise] = [runChild(RUN_PROC_A, runProcAPath, readyA), runChild(RUN_PROC_B, runProcBPath, readyB)];
            while (!fsSync.existsSync(readyA) || !fsSync.existsSync(readyB)) await new Promise(resolve => setTimeout(resolve, 10));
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

            const events     = (await fs.readFile(eventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
            const bootEvents = events.filter(e => e.event === 'applyVerifierBoot');
            expect(events.filter(e => e.event === 'generateKeyPair')).toHaveLength(1);
            expect(events.filter(e => e.event === 'dispatch')).toHaveLength(1);
            expect(bootEvents).toHaveLength(1);
            expect(bootEvents[0].custodySha256).toBe(createHash('sha256').update(await fs.readFile(custodyPath)).digest('hex'));
        });
    });
});
