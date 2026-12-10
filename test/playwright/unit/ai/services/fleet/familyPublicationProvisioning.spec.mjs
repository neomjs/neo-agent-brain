import {expect, test}                                            from '@playwright/test';
import Database                                                  from 'better-sqlite3';
import {spawn}                                                   from 'node:child_process';
import {createHash, createPrivateKey, generateKeyPairSync, sign} from 'node:crypto';
import fsSync                                                    from 'node:fs';
import fs                                                        from 'node:fs/promises';
import os                                                        from 'node:os';
import path                                                      from 'node:path';
import {fileURLToPath}                                           from 'node:url';
import * as yaml                                                 from 'js-yaml';

import {hostLayout, productionObservers}                        from '../../../../../../ai/scripts/setup/firstRun.mjs';
import {parseArgs as parseJournalArgs, runCli as runJournalCli} from '../../../../../../ai/scripts/fleet/familyPublicationJournal.mjs';
import {runCli as runSubjectBindingsCli}                          from '../../../../../../ai/scripts/maintenance/subjectBindings.mjs';
import {initializeFamilyPublicationJournal}                       from '../../../../../../ai/services/fleet/familyPublicationJournalCustody.mjs';
import {
    DEFAULT_PUBLICATION_ISSUER, EMPTY_FOUNDING_TEXT, PUBLICATION_SIGNER_CONTAINER_PATH, PUBLICATION_SIGNER_SECRET_NAME,
    buildBootDescriptor, deriveEd25519Spki, expectedLineageHead, inspectPrivateCustodyFile,
    provisionFamilyPublicationTrust, resolveOriginalProvisioningRun, writePrivateCustodyFile
} from '../../../../../../ai/services/fleet/familyPublicationProvisioning.mjs';
import {RECIPE_STEPS, RECIPE_VERSION, STEP_STATUSES, evaluateRecipe}                                from '../../../../../../ai/services/fleet/firstRunRecipe.mjs';
import {EFFECT_IDS, createHost, persistSetupRecord, recordConsent}                                  from '../../../../../../ai/services/fleet/hostEffects.mjs';
import {presets}                                                                                    from '../../../../../../ai/services/fleet/placementPresets.mjs';
import {createPlaneWitnessClient}                                                                   from '../../../../../../ai/services/fleet/planeWitnessClient.mjs';
import {inspectPreservedPublicationEnv, performEffects, provisionPublicationInSetup, settlePending} from '../../../../../../ai/services/fleet/setupOrchestration.mjs';
import {
    RECEIPT_OUTCOMES, RETIRE_REASONS, createSetupRecord, describeRecordProblem,
    findReceipt, retireCurrentProof, setupRecordPath, withClass9, withClass9Failure, withReceipt
} from '../../../../../../ai/services/fleet/setupRunRecord.mjs';
import {consumeIdentityPublicationBoot, readIdentityPublicationLineage, verifyIdentityPublicationInTransaction} from '../../../../../../ai/services/memory-core/helpers/identityPublicationLineage.mjs';
import {readIdentityPublicationSnapshot}                                                                        from '../../../../../../ai/services/memory-core/helpers/identityPublicationAdmission.mjs';
import {installIdentityFoundingSource}                                                                          from '../../../../../../ai/services/memory-core/helpers/identityFoundingStorage.mjs';
import {fenceIdentityPublication}                                                                               from '../../../../../../ai/services/memory-core/helpers/identityPublicationFence.mjs';
import {readSubjectBindingActivation, readSubjectBindingRecords}                                                from '../../../../../../ai/services/memory-core/helpers/subjectBinding.mjs';
import {stringifyCanonicalJson}                                                                                 from '../../../../../../ai/services/shared/canonicalJson.mjs';
import {compileFoundingFamilySeed}                                                                              from '../../../../../../ai/graph/identityFoundingSeed.mjs';
import {target as mcTarget}                                                                                     from './fixtures/familyPublicationFixture.mjs';

const
    brainRoot               = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
    configSourcePath        = path.join(brainRoot, 'ai/configBase.mjs'),
    composeOverlay          = path.join(brainRoot, 'deploy/cloud/docker-compose.local-agent-os.yml'),
    RUN_A                   = '0f1e2d3c-4b5a-4968-8777-6655443322aa',
    RUN_B                   = '1a2b3c4d-5e6f-4789-9abc-def012345678',
    RUN_C                   = '2b3c4d5e-6f7a-4890-abcd-ef0123456789',
    NOW                     = Date.UTC(2026, 11, 4, 6, 0, 0),
    PAT                     = 'ghp_FAKEPAT0123456789abcdefghijklmnopqrstuv',
    FORGE_CLI               = 'ai/scripts/fleet/forgeConnections.mjs',
    PUBLICATION_JOURNAL_CLI = 'ai/scripts/fleet/familyPublicationJournal.mjs',
    SUBJECT_BINDINGS_CLI    = 'ai/scripts/maintenance/subjectBindings.mjs',
    target                  = {...mcTarget, endpoint: 'http://127.0.0.1:3102'},
    COLD                    = new Error('connect ECONNREFUSED 127.0.0.1:3102');

// the operator's reviewed founding input, which a plane with history needs before class 9 binds it
const FOUNDING = stringifyCanonicalJson({sourceRevision: 'reviewed-rev-1', seed: compileFoundingFamilySeed({
    identities: [{id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'claude'}}],
    subjects  : [{identityKey: '@founder', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900001'}}]
})});

const openMcDatabase = (filePath = ':memory:') => {
    const db = new Database(filePath);
    db.exec('CREATE TABLE Nodes (id TEXT PRIMARY KEY, user_id TEXT, data TEXT NOT NULL); CREATE TABLE Edges (id TEXT PRIMARY KEY, user_id TEXT, source TEXT, target TEXT, type TEXT, data TEXT NOT NULL);');
    return db;
};

const parseEnvLines = envText => Object.fromEntries(
    envText.split(/\r?\n/).filter(l => l && !l.startsWith('#') && l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
);

const mintEd25519Base64Url = () => generateKeyPairSync('ed25519').privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
const writeCustody         = (filePath, kid, priv = mintEd25519Base64Url()) =>
    writePrivateCustodyFile({filePath, target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, kid, privateKeyDerBase64Url: priv});

function scriptedForge() {
    const declared = {authProvider: 'github', endpoint: 'https://api.github.com'};
    let   store    = null;
    return ([command, ...options]) => {
        if (command === 'init') { store = {binding: null}; return {ok: true, applied: true, version: 1}; }
        if (command === 'register') {
            store.binding = {connectionId: 'conn-1', authProvider: options[options.indexOf('--provider') + 1]};
            return {ok: true, connectionId: 'conn-1', applied: true};
        }
        return {ok: true, declared, declaredReason: null, state: store ? 'ok' : 'absent', reason: null, binding: store?.binding ?? null, tombstoned: false};
    };
}

function signPublicationEnvelope(priv, {issuer = DEFAULT_PUBLICATION_ISSUER, kid, audience = target.planeId, now = 1000} = {}) {
    const payload = Buffer.from(stringifyCanonicalJson({
        version : 1, purpose: 'identity-family-publication', audience, issuer, kid,
        issuedAt: now, expiresAt: now + 300000, operation: {kind: 'baseline', operationId: 'op-1'}
    }));
    const sig = sign(null, Buffer.concat([Buffer.from('neo.identity-family-publication.v1\0'), payload]), createPrivateKey({key: Buffer.from(priv, 'base64url'), format: 'der', type: 'pkcs8'}));
    return `${payload.toString('base64url')}.${sig.toString('base64url')}`;
}

function makeClass9Section({attemptId, kid, originRunId = RUN_A, reservedHead, reserveOutcome = 'witnessed', generate = null, consume = null}) {
    const witnessed = reserveOutcome === 'witnessed';
    return {
        current: {
            attemptId, consume, generate, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId, target: mcTarget,
            reserve: {
                dispatchedAt    : '2026-12-04T06:00:00.000Z', expectedPreviousHead: null, failureCode: null,
                intendedNextHead: reservedHead, outcome: reserveOutcome,
                witnessedAt     : witnessed ? '2026-12-04T06:00:02.000Z' : null, witnessedHead: witnessed ? reservedHead : null
            }
        },
        retired: []
    };
}

async function seedReservedOrigin(fixture, {
    attemptId, kid, originRunId = RUN_A, reserveOutcome = 'witnessed', withCustody = false,
    withBoundMc = false, withJournal = withBoundMc, generate = null, consume = null, buildSections = null, transformOrigin = null
}) {
    const
        custodyPath = fixture.custodyPath,
        reserveBoot = buildBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId, target: mcTarget}),
        reserved    = consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
    fixture.setBootText(reserveBoot);

    const custody   = withCustody ? writeCustody(custodyPath, kid) : null;
    let   boundBoot = null, boundWitness = null;
    if (withJournal && fixture.journalDir) {
        initializeFamilyPublicationJournal({
            directory: fixture.journalDir,
            issuer   : DEFAULT_PUBLICATION_ISSUER,
            target   : mcTarget
        });
    }
    if (withBoundMc) {
        boundBoot    = buildBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId, publicKey: custody.publicKey, target: mcTarget});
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

function createSpiedHost(baseHost, {envPath, originRecordPath, onEnvWrite, onOriginDispatch} = {}) {
    const resolvedEnv = envPath ? path.resolve(envPath) : null, resolvedOrigin = originRecordPath ? path.resolve(originRecordPath) : null, baseFs = baseHost.fsModule;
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
        platform: baseHost.platform, uid: baseHost.uid, now: baseHost.now, run: baseHost.run
    });
}

function makeCountedPublication(fixture, {readLineage = fixture.readLineage, generateKeyPair = mintEd25519Base64Url, ...rest} = {}) {
    const counts = {read: 0, mint: 0};
    return {
        counts,
        publication: {
            setupRoot      : fixture.setupRoot, readLineage: async () => { counts.read++; return readLineage(); },
            generateKeyPair: () => { counts.mint++; return generateKeyPair(); }, ...rest
        }
    };
}

async function writeStaleLease(dir, {pid = 999999, owner = 'class9-provisioning', ownerToken = 'dead0000-0000-4000-8000-000000009999', ageMs = 120000} = {}) {
    const
        key      = createHash('sha256').update(`${mcTarget.planeId}\0${mcTarget.dataRoot}`, 'utf8').digest('hex').slice(0, 16),
        lockPath = path.join(dir, `.class9-provisioning-${key}.lock`),
        staleAt  = new Date(Date.now() - ageMs),
        staleIso = staleAt.toISOString();
    await fs.writeFile(lockPath, JSON.stringify({pid, owner, ownerToken, startedAt: staleIso, lastPulse: staleIso}), {mode: 0o600});
    await fs.utimes(lockPath, staleAt, staleAt);
    return lockPath;
}

async function withTempDir(prefix, fn) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    try { return await fn(dir); } finally { await fs.rm(dir, {recursive: true, force: true}); }
}

function expectBoundEnv(parsedEnv, expectedBoot, expectedSignerHost) {
    expect(parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(expectedBoot);
    expect(parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(expectedSignerHost);
    expect(parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe(PUBLICATION_SIGNER_CONTAINER_PATH);
}

async function expectBlockedEffects(fixture, {
    expectedToken,
    expectedComposeLen,
    expectedReads = 0,
    expectedEnvBytes = null,
    expectEnvAbsent = false,
    expectNoCustody = false,
    readLineage,
    ...runOpts
}) {
    const reports = [], {counts, publication} = makeCountedPublication(fixture, readLineage ? {readLineage} : {});
    const res     = await fixture.runEffects({report: msg => reports.push(msg), publication, ...runOpts});
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(expectedToken);
    expect(counts.mint).toBe(0);
    expect(counts.read).toBe(expectedReads);
    expect(fixture.composeLog).toHaveLength(expectedComposeLen);
    if (expectedEnvBytes) expect((await fs.readFile(fixture.envPath)).equals(expectedEnvBytes)).toBe(true);
    if (expectEnvAbsent) expect(fsSync.existsSync(fixture.envPath)).toBe(false);
    if (expectNoCustody) expect(fsSync.existsSync(fixture.custodyPath)).toBe(false);
    return res;
}

/** @summary Creates a disposable host setup environment backed by real filesystem + real SQLite MC. */
async function withFixture(fn, {runId = RUN_A, preset = 'local-small', desktopWake = 'declined'} = {}) {
    const
        root           = fsSync.realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'family-pub-prov-'))),
        stateRoot      = path.join(root, 'state'),
        fleetVolumeDir = path.join(root, 'fleet-volume'),
        journalDir     = path.join(fleetVolumeDir, 'family-publication'),
        setupRoot      = path.join(stateRoot, 'setup'),
        recordPath     = setupRecordPath(setupRoot, runId),
        patPath        = path.join(root, 'operator', 'plane-pat'),
        dbPath         = path.join(root, 'sqlite', 'memory-core-graph.sqlite'),
        forge          = scriptedForge(),
        composeLog     = [],
        envLog         = [],
        journalLog     = [],
        subjectBindLog = [];
    let bootText = null, foundingFailure = null, tick = 0, lastMountedDir = null;

    await fs.mkdir(path.dirname(dbPath), {recursive: true, mode: 0o700});
    const db = openMcDatabase(dbPath);
    db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)')
        .run('@founder', JSON.stringify({id: '@founder', label: 'AgentIdentity', properties: {accountType: 'agent'}}));
    await fs.mkdir(fleetVolumeDir, {recursive: true, mode: 0o700});

    const layout = {
        homeDir       : path.join(root, 'home'), stateRoot, repoRoot: brainRoot, nodeBin: process.execPath,
        envFile       : path.join(stateRoot, 'config', 'local-agent-os.env'), secretsDir: path.join(stateRoot, 'secrets'),
        composeDir    : path.join(brainRoot, 'deploy', 'cloud'), composeFiles: ['docker-compose.yml', 'docker-compose.local-agent-os.yml'],
        composeProject: 'neo-local-agent-os', wakeTemplatePath: path.join(brainRoot, 'deploy', 'host', 'com.neomjs.agent-os-wake.plist')
    };

    const host = createHost({
        fsModule: fs, platform: () => 'darwin', uid: () => typeof process.getuid === 'function' ? process.getuid() : 501,
        now     : () => NOW + (++tick * 1000),
        run     : async (command, args) => {
            if (command === 'docker' && args[0] === 'ps') return {stdout: composeLog.length > 0 ? 'cid-mc-1\n' : '', stderr: ''};
            if (command === 'docker' && args[0] === 'inspect') {
                const fallback = path.join(stateRoot, desktopWake === 'enabled' ? 'wake-receiver' : 'wake-receiver-disabled', 'records');
                return {stdout: JSON.stringify([{Destination: '/app/wake-receiver-records', Source: lastMountedDir ?? fallback}]), stderr: ''};
            }
            if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                const envIdx    = args.indexOf('--env-file'), envText = await fs.readFile(envIdx >= 0 ? args[envIdx + 1] : layout.envFile, 'utf8');
                const parsedEnv = parseEnvLines(envText), rawBoot = parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT ?? null;
                bootText = rawBoot === 'null' ? null : rawBoot;
                if (parsedEnv.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR) lastMountedDir = parsedEnv.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR;
                const diskSnapshot = await fs.readFile(recordPath, 'utf8').then(JSON.parse, () => null);
                const mcWitness    = bootText !== null ? consumeIdentityPublicationBoot(db, bootText, mcTarget) : null;
                // Memory Core's boot order: the founding installs once lineage is bound, and a refusal keeps publication down by name
                const founding  = parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING && parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING !== 'null' ? JSON.parse(parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING) : null;
                const installed = founding && mcWitness?.state === 'bound' ? installIdentityFoundingSource(db, {bootText, target: mcTarget, ...founding}) : null;
                foundingFailure    = installed && installed.state !== 'installed' && installed.state !== 'idempotent' ? installed.code ?? 'founding-source-unavailable' : null;
                envLog.push({envText, parsedEnv, bootText});
                composeLog.push({parsedEnv, bootText, mcWitness, diskSnapshot});
                return {stdout: '', stderr: ''};
            }
            if (args.includes(PUBLICATION_JOURNAL_CLI)) {
                const cliArgs = args.slice(args.indexOf(PUBLICATION_JOURNAL_CLI) + 1);
                journalLog.push({args: [...args], cliArgs});
                const result = runJournalCli({args: parseJournalArgs(cliArgs), fleetDataDir: fleetVolumeDir});
                const stdout = JSON.stringify(result);
                if (!result.ok) {
                    throw Object.assign(new Error(`publication journal CLI refused (${result.code})`), {stdout, stderr: ''});
                }
                return {stdout, stderr: ''};
            }
            if (args.includes(SUBJECT_BINDINGS_CLI)) {
                const cliArgs = args.slice(args.indexOf(SUBJECT_BINDINGS_CLI) + 1);
                subjectBindLog.push({args: [...args], cliArgs});
                const result = await runSubjectBindingsCli(['node', SUBJECT_BINDINGS_CLI, ...cliArgs], {
                    aiConfig: {
                        identityPublicationBoot: bootText,
                        plane                  : {id: mcTarget.planeId, dataRoot: mcTarget.dataRoot},
                        storagePaths           : {graph: dbPath}
                    },
                    now: host.now
                });
                return {stdout: JSON.stringify(result), stderr: ''};
            }
            if (args.includes(FORGE_CLI)) return {stdout: JSON.stringify(forge(args.slice(args.indexOf(FORGE_CLI) + 1))), stderr: ''};
            return {stdout: '', stderr: ''};
        }
    });

    await fs.mkdir(path.dirname(patPath), {recursive: true});
    await fs.writeFile(patPath, `${PAT}\n`, {mode: 0o600});
    await fs.mkdir(setupRoot, {recursive: true, mode: 0o700});

    const createRun = async (id, {consented = true, preset: p = preset, desktopWake: dw = desktopWake} = {}) => {
        const rp = setupRecordPath(setupRoot, id);
        let   r  = createSetupRecord({runId: id, target, recipeVersion: RECIPE_VERSION, now: host.now});
        await persistSetupRecord(rp, r, host);
        if (consented) {
            r = (await recordConsent({stepId: 'preset', answer: p, record: r, recordPath: rp, host})).record;
            r = (await recordConsent({stepId: 'plane-credential', answer: patPath, record: r, recordPath: rp, host})).record;
            r = (await recordConsent({stepId: 'desktop-wake', answer: dw, record: r, recordPath: rp, host})).record;
        }
        return {record: r, recordPath: rp};
    };

    const {record} = await createRun(runId);

    const makeObservers = ({host: obsHost = host, probe, healthcheck} = {}) => {
        const observers = productionObservers({
            layout, host: obsHost,
            probe      : probe ?? (async () => ({host: {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'}, guest: null, observed: {}, runningPlane: composeLog.length > 0 ? {project: layout.composeProject} : null})),
            healthcheck: healthcheck ?? (async () => { if (composeLog.length === 0) throw COLD; return {plane: {id: target.planeId, dataRoot: target.dataRoot}, status: 'healthy'}; }),
            validate   : async ({preset: chosenPreset}) => ({provider: {ok: true, model: 'm'}, embedding: {ok: true, dimension: chosenPreset.vectorDimension}})
        });
        return {observers, evaluate: rec => evaluateRecipe({target, record: rec, presets, now: obsHost.now, observers})};
    };

    const planeClientFactory = ({endpoint, credential}) => {
        let written = null;
        return {
            endpoint, credential,
            addMemory  : async content => { written = content.prompt; return {id: 'mem-1', sessionId: 's', timestamp: 't'}; },
            recentTurns: async () => ({count: 1, turns: [{id: 'mem-1', prompt: written}], nextCursor: null}),
            recall     : async () => ({count: 1, results: [{id: 'mem-1', prompt: written}]}),
            close      : async () => {}
        };
    };

    const evaluateHost = makeObservers().evaluate;
    const fixture      = {
        root, stateRoot, fleetVolumeDir, journalDir, setupRoot, recordPath, patPath, dbPath, db, layout, host, record, composeLog, envLog, journalLog, subjectBindLog,
        custodyPath : path.join(layout.secretsDir, PUBLICATION_SIGNER_SECRET_NAME), envPath: path.resolve(layout.envFile),
        readLineage : () => readIdentityPublicationLineage(db, bootText, mcTarget), getBootText: () => bootText, setBootText: next => { bootText = next; },
        readSnapshot: async () => foundingFailure ? {code: foundingFailure, state: 'unavailable'} : bootText === null
            ? {code: 'publication-not-provisioned', state: 'unavailable'}
            : readIdentityPublicationSnapshot(db, {bootText, target: mcTarget}),
        makeObservers, evaluateHost, createRun, planeClientFactory,
        runEffects : async ({record: r = record, recordPath: rp = recordPath, host: h = host, evaluate = evaluateHost, evaluation, effectIds, report = () => {}, createPlaneClient = planeClientFactory, publication} = {}) =>
            performEffects({record: r, recordPath: rp, host: h, layout, target, evaluation: evaluation ?? await evaluate(r), evaluate, ...(effectIds ? {effectIds} : {}), report, configSourcePath, createPlaneClient, ...(publication ? {publication: {readSnapshot: fixture.readSnapshot, ...publication}} : {})}),
        runProvision: ({record: r = record, recordPath: rp = recordPath, host: h = host, readLineage: rl = fixture.readLineage, readSnapshot: rs = fixture.readSnapshot, founding = FOUNDING, ...rest} = {}) =>
            provisionPublicationInSetup({setupRoot, record: r, recordPath: rp, host: h, layout, target, readLineage: rl, readSnapshot: rs, founding, ...rest})
    };
    try { return await fn(fixture); }
    finally {
        db.close();
        await fs.chmod(layout.secretsDir, 0o700).catch(() => {});
        await fs.chmod(fixture.custodyPath, 0o600).catch(() => {});
        await fs.rm(root, {recursive: true, force: true});
    }
}

async function withBoundFixture(fn, {attemptId = 'attempt-bound-1', kid = 'gen-bound-1', desktopWake = 'declined'} = {}) {
    return withFixture(async fixture => {
        const boundRecord = await fixture.runEffects({publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => attemptId, mintKid: () => kid}});
        expect(boundRecord.class9.current.consume.outcome).toBe('consumed');
        return fn({fixture, boundRecord, custodyPath: fixture.custodyPath, envPath: fixture.envPath});
    }, {desktopWake});
}

test.describe('familyPublicationProvisioning', () => {
    test('fresh install provisions verifier-first in one resumable update, persists dispatch-before-mint, enforces 0o700/0o600 custody, and verifies consumed agreement in real SQLite', async () => {
        await withFixture(async fixture => {
            const reports   = [];
            let   mintCalls = 0, diskAtMint = null, custodyAtMint = null;

            const record = await fixture.runEffects({
                report     : msg => reports.push(msg),
                publication: {
                    setupRoot      : fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => 'attempt-fresh-1', mintKid: () => 'gen-fresh-1',
                    generateKeyPair: () => {
                        mintCalls++;
                        diskAtMint    = JSON.parse(fsSync.readFileSync(fixture.recordPath, 'utf8'));
                        custodyAtMint = fsSync.existsSync(fixture.custodyPath);
                        return mintEd25519Base64Url();
                    }
                }
            });

            expect(reports).toEqual([]);
            expect(mintCalls).toBe(1);
            expect(custodyAtMint).toBe(false);
            expect(diskAtMint.class9.current.reserve.outcome).toBe('witnessed');
            expect(diskAtMint.class9.current.generate).toMatchObject({outcome: 'dispatched', custodyPath: fixture.custodyPath});
            expect(fixture.composeLog).toHaveLength(3);

            const [initialUp, phase1Up, phase2Up] = fixture.composeLog;
            expect(initialUp.bootText).toBeNull();
            expect(initialUp.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBeUndefined();
            expect(initialUp.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBeUndefined();

            expect(phase1Up.diskSnapshot.class9.current.reserve.outcome).toBe('dispatched');
            expect(phase1Up.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBeDefined();
            // a plane setup creates gets the empty seed with its first trust write, so a resumed run keeps it
            expect(phase1Up.parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING).toBe(EMPTY_FOUNDING_TEXT);
            expect(phase1Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBeUndefined();
            expect(phase1Up.parsedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBeUndefined();
            expect(JSON.parse(phase1Up.bootText)).toEqual({issuer: DEFAULT_PUBLICATION_ISSUER, reservation: {attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A}, target: mcTarget, trust: null, version: 1});
            expect(phase1Up.mcWitness).toMatchObject({state: 'reserved', fingerprint: null});

            const
                dirStat  = await fs.lstat(fixture.layout.secretsDir),
                fileStat = await fs.lstat(fixture.custodyPath),
                rawCust  = await fs.readFile(fixture.custodyPath, 'utf8'),
                custJson = JSON.parse(rawCust),
                derived  = deriveEd25519Spki(custJson.privateKey);

            expect(dirStat.mode & 0o777).toBe(0o700);
            expect(fileStat.mode & 0o777).toBe(0o600);
            expect(Object.keys(custJson).sort()).toEqual(['issuer', 'kid', 'privateKey', 'target', 'version']);
            expect(custJson).toMatchObject({version: 1, target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-fresh-1'});
            expect(rawCust.trimEnd()).toBe(stringifyCanonicalJson(custJson));
            expect(derived).not.toBeNull();

            expectBoundEnv(phase2Up.parsedEnv, phase2Up.parsedEnv.NEO_IDENTITY_PUBLICATION_BOOT, fixture.custodyPath);
            expect(phase2Up.parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING).toBe(EMPTY_FOUNDING_TEXT);
            expect((await fixture.readSnapshot()).publicationObservation.founding.digest).toBe(JSON.parse(EMPTY_FOUNDING_TEXT).seed.digest);
            expect(JSON.parse(phase2Up.bootText)).toEqual({issuer: DEFAULT_PUBLICATION_ISSUER, reservation: {attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A}, target: mcTarget, trust: [{kid: 'gen-fresh-1', publicKey: derived.publicKey}], version: 1});
            expect(phase2Up.mcWitness).toMatchObject({
                state: 'bound', fingerprint: derived.fingerprint,
                head : expectedLineageHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId: 'attempt-fresh-1', kid: 'gen-fresh-1', originRunId: RUN_A, fingerprint: derived.fingerprint})
            });

            const finalRecordRaw = await fs.readFile(fixture.recordPath, 'utf8');
            expect(finalRecordRaw).not.toContain('privateKey');
            expect(finalRecordRaw).not.toContain(custJson.privateKey);
            expect(record.class9.current.consume).toMatchObject({outcome: 'consumed', witnessedFingerprint: derived.fingerprint, witnessedHead: phase2Up.mcWitness.head});
            expect(findReceipt(record, EFFECT_IDS.verify).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const envelope = signPublicationEnvelope(custJson.privateKey, {kid: 'gen-fresh-1'});
            expect(fixture.db.transaction(() => verifyIdentityPublicationInTransaction(fixture.db, fixture.getBootText(), mcTarget, envelope, 1000)).immediate().authenticated).toBe(true);
        });
    });

    test('first ordinary upgrade on pre-existing accepted plane provisions class9 in one update and preserves class9 across archived receipt replacements', async () => {
        await withFixture(async fixture => {
            let record = await fixture.runEffects({createPlaneClient: null});
            expect(record.class9).toBeUndefined();
            expect(findReceipt(record, EFFECT_IDS.writeEnv).outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(findReceipt(record, EFFECT_IDS.composeUp).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const preUpgradeEval = await fixture.evaluateHost(record);
            expect(preUpgradeEval.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.ok);
            expect(preUpgradeEval.steps.find(s => s.id === EFFECT_IDS.composeUp).status).toBe(STEP_STATUSES.ok);

            const reports = [], {counts, publication} = makeCountedPublication(fixture, {mintAttemptId: () => 'attempt-upgrade-1', mintKid: () => 'gen-upgrade-1'});
            const refusal = [];
            // a plane with history never binds on an implied empty seed: without the reviewed input nothing is written
            const unfounded = await fixture.runEffects({record, evaluation: preUpgradeEval, report: msg => refusal.push(msg), publication});
            expect(refusal).toEqual([expect.stringContaining('founding-input-required')]);
            expect(unfounded.class9.current ?? null).toBeNull();
            expect(fixture.composeLog.filter(entry => entry.bootText !== null)).toHaveLength(0);

            publication.founding = FOUNDING;
            record = await fixture.runEffects({record: unfounded, evaluation: await fixture.evaluateHost(unfounded), report: msg => reports.push(msg), publication});

            expect(reports).toEqual([]);
            expect(counts.mint).toBe(1);
            expect(record.class9.current.consume.outcome).toBe('consumed');
            expect(record.history.some(entry => entry.effectId === EFFECT_IDS.writeEnv)).toBe(true);
            expect(record.history.some(entry => entry.effectId === EFFECT_IDS.composeUp)).toBe(true);
            expect(findReceipt(record, EFFECT_IDS.verify).outcome).toBe(RECEIPT_OUTCOMES.accepted);

            const boundEnvBefore  = parseEnvLines(await fs.readFile(fixture.envPath, 'utf8'));
            const boundBootBefore = boundEnvBefore.NEO_IDENTITY_PUBLICATION_BOOT, boundSignerHost = boundEnvBefore.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE;
            const boundHeadBefore = record.class9.current.consume.witnessedHead;
            expect(boundEnvBefore.NEO_IDENTITY_PUBLICATION_FOUNDING).toBe(FOUNDING);
            expect((await fixture.readSnapshot()).publicationObservation.founding.digest).toBe(JSON.parse(FOUNDING).seed.digest);

            record = (await recordConsent({stepId: 'preset', answer: 'local-full', record, recordPath: fixture.recordPath, host: fixture.host})).record;
            const afterConsentEval = await fixture.evaluateHost(record);
            expect(afterConsentEval.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.pending);

            const noReMint = {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: () => { throw new Error('must never mint replacement key after bound'); }};
            const updated  = await fixture.runEffects({record, evaluation: afterConsentEval, report: msg => reports.push(msg), publication: noReMint});

            expect(reports).toEqual([]);
            const afterEnv = parseEnvLines(await fs.readFile(fixture.envPath, 'utf8'));
            expectBoundEnv(afterEnv, boundBootBefore, boundSignerHost);
            expect(afterEnv.NEO_IDENTITY_PUBLICATION_FOUNDING).toBe(FOUNDING);
            expect(JSON.parse(afterEnv.NEO_IDENTITY_PUBLICATION_BOOT).trust).not.toBeNull();
            expect(updated.class9.current.consume.witnessedHead).toBe(boundHeadBefore);
            expect((await fixture.readLineage()).state).toBe('bound');

            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B, {preset: 'local-full', desktopWake: 'enabled'});
            const composeCountBeforeRunB                  = fixture.composeLog.length, reportsB = [], evalB = await fixture.evaluateHost(recordB);
            expect(evalB.steps.find(s => s.id === EFFECT_IDS.writeEnv).status).toBe(STEP_STATUSES.pending);
            await fixture.runEffects({record: recordB, recordPath: runBPath, evaluation: evalB, effectIds: [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp], report: msg => reportsB.push(msg), publication: noReMint});

            expect(reportsB).toEqual([]);
            const runBComposes = fixture.composeLog.slice(composeCountBeforeRunB);
            expect(runBComposes.length).toBeGreaterThan(0);
            for (const entry of runBComposes) {
                expectBoundEnv(entry.parsedEnv, boundBootBefore, boundSignerHost);
                expect(entry.parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING).toBe(FOUNDING);
            }
            expectBoundEnv(parseEnvLines(await fs.readFile(fixture.envPath, 'utf8')), boundBootBefore, boundSignerHost);
        });
    });

    test('interruption recovery across reserve-dispatched, lost-ack, generate-dispatched, staged, and lost-consume-ack converges once or refuses custody-missing without re-minting', async () => {
        const stagedGen   = (c, cp) => ({custodyPath: cp, dispatchedAt: '2026-12-04T06:00:05.000Z', failureCode: null, fingerprint: c.fingerprint, outcome: 'staged', publicKey: c.publicKey, stagedAt: '2026-12-04T06:00:06.000Z'});
        const dispConsume = (prev, next) => ({consumedAt: null, dispatchedAt: '2026-12-04T06:00:08.000Z', expectedPreviousHead: prev, failureCode: null, intendedNextHead: next, outcome: 'dispatched', witnessedFingerprint: null, witnessedHead: null});

        const scenarios = [
            {name: 'phase1-reserve-parked', attemptId: 'attempt-int-reserve', kid: 'gen-int-reserve', mintExpected: 1, sameRun: true},
            {name: 'lost-reserve-ack', attemptId: 'attempt-lost-ack', kid: 'gen-lost-ack', mintExpected: 1, seed: {reserveOutcome: 'dispatched'}},
            {name: 'custody-before-staged', attemptId: 'attempt-custody-landed', kid: 'gen-custody-landed', mintExpected: 0, seed: {withCustody: true, buildSections: ({custodyPath}) => ({generate: {custodyPath, dispatchedAt: '2026-12-04T06:00:05.000Z', failureCode: null, fingerprint: null, outcome: 'dispatched', publicKey: null, stagedAt: null}})}},
            {name: 'staged-consume-dispatched', attemptId: 'attempt-consume-dispatched', kid: 'gen-consume-dispatched', mintExpected: 0, seed: {withCustody: true, buildSections: ({custody: c, custodyPath, reserved}) => ({generate: stagedGen(c, custodyPath), consume: dispConsume(reserved.head, expectedLineageHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId: 'attempt-consume-dispatched', kid: 'gen-consume-dispatched', originRunId: RUN_A, fingerprint: c.fingerprint}))})}},
            {name: 'mc-bound-lost-consume-ack', attemptId: 'attempt-lost-consume-ack', kid: 'gen-lost-consume-ack', mintExpected: 0, syncEnv: true, seed: {withCustody: true, withBoundMc: true, buildSections: ({custody: c, custodyPath, reserved, boundWitness}) => ({generate: stagedGen(c, custodyPath), consume: dispConsume(reserved.head, boundWitness.head)})}}
        ];

        for (const s of scenarios) {
            await withFixture(async fixture => {
                let runRec = fixture.record, runPath = fixture.recordPath, seeded = null;
                if (s.sameRun) {
                    runRec = withClass9(fixture.record, makeClass9Section({attemptId: s.attemptId, kid: s.kid, reservedHead: expectedLineageHead({target: mcTarget, issuer: DEFAULT_PUBLICATION_ISSUER, attemptId: s.attemptId, kid: s.kid, originRunId: RUN_A}), reserveOutcome: 'dispatched'}));
                    await persistSetupRecord(fixture.recordPath, runRec, fixture.host);
                } else {
                    seeded = await seedReservedOrigin(fixture, {attemptId: s.attemptId, kid: s.kid, ...s.seed});
                    ({record: runRec, recordPath: runPath} = await fixture.createRun(RUN_B));
                }

                let   mintCalls = 0;
                const res       = await fixture.runProvision({
                    record         : runRec, recordPath: runPath, mintAttemptId: () => 'must-not-replace-attempt', mintKid: () => 'must-not-replace-kid',
                    generateKeyPair: () => { if (!s.mintExpected) throw new Error(`unexpected mint in ${s.name}`); mintCalls++; return mintEd25519Base64Url(); }
                });

                expect(mintCalls).toBe(s.mintExpected);
                expect(res).toMatchObject({state: 'bound', attemptId: s.attemptId, kid: s.kid, originRunId: RUN_A});
                const persistedOrigin = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
                expect(persistedOrigin.class9.current.reserve.outcome).toBe('witnessed');
                expect(persistedOrigin.class9.current.consume.outcome).toBe('consumed');
                if (!s.sameRun) expect(JSON.parse(await fs.readFile(runPath, 'utf8')).class9).toBeUndefined();
                if (seeded?.custody) {
                    expect(res.fingerprint).toBe(seeded.custody.fingerprint);
                    expect(persistedOrigin.class9.current.generate).toMatchObject({outcome: 'staged', fingerprint: seeded.custody.fingerprint});
                }
                if (s.syncEnv) {
                    expect(res.reconciled).toBe(true);
                    expect(persistedOrigin.class9.current.consume.witnessedHead).toBe(seeded.boundWitness.head);
                    const syncedEnv = parseEnvLines(await fs.readFile(fixture.envPath, 'utf8'));
                    expect(syncedEnv.NEO_IDENTITY_PUBLICATION_BOOT).toBe(seeded.boundBoot);
                    expect(syncedEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE).toBe(seeded.custodyPath);
                }
            });
        }

        await withFixture(async fixture => {
            const {originRecord} = await seedReservedOrigin(fixture, {
                attemptId      : 'attempt-gen-dispatch', kid: 'gen-gen-dispatch',
                transformOrigin: base => ({
                    ...withReceipt(base, {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.accepted, inputDigest: 'env-1', acceptedAt: '2026-12-04T06:00:00.000Z', digest: 'd1', references: [fixture.envPath]}),
                    history: [{retiredAt: '2026-12-04T06:00:01.000Z', reason: RETIRE_REASONS.inputChanged, recipeVersion: RECIPE_VERSION, target: base.target, effectId: EFFECT_IDS.writeEnv, receipt: {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.accepted, inputDigest: 'env-0', acceptedAt: '2026-12-04T05:59:00.000Z'}}]
                }),
                generate: {custodyPath: fixture.custodyPath, dispatchedAt: '2026-12-04T06:00:05.000Z', failureCode: null, fingerprint: null, outcome: 'dispatched', publicKey: null, stagedAt: null}
            });
            let   mintCalls = 0;
            const noMint    = () => { mintCalls++; return mintEd25519Base64Url(); };
            expect(await fixture.runProvision({record: originRecord, generateKeyPair: noMint})).toMatchObject({state: 'refused', code: 'custody-missing', originRunId: RUN_A});
            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B, {consented: false});
            expect(await fixture.runProvision({record: recordB, recordPath: runBPath, generateKeyPair: noMint})).toMatchObject({state: 'refused', code: 'custody-missing', originRunId: RUN_A});
            expect(mintCalls).toBe(0);
            const persistedOrigin = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
            expect(persistedOrigin.history).toHaveLength(1);
            expect(persistedOrigin.class9.current.generate.dispatchedAt).toBe('2026-12-04T06:00:05.000Z');
        });
    });

    test('retireCurrentProof moves class9.current into readable class9.retired, and resuming against retired generation refuses generation-retired without minting', async () => {
        await withFixture(async fixture => {
            const record  = await fixture.runEffects({createPlaneClient: null, publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => 'attempt-retire-1', mintKid: () => 'gen-retire-1'}});
            const retired = retireCurrentProof(record, {target, recipeVersion: RECIPE_VERSION + 1, reason: RETIRE_REASONS.versionChanged, now: fixture.host.now});

            expect(retired.class9.current).toBeNull();
            expect(retired.class9.retired).toHaveLength(1);
            expect(retired.class9.retired[0]).toMatchObject({attemptId: 'attempt-retire-1', kid: 'gen-retire-1', originRunId: RUN_A, previousRecipeVersion: RECIPE_VERSION, retiredReason: RETIRE_REASONS.versionChanged});
            expect(record.class9.current.attemptId).toBe('attempt-retire-1');

            await persistSetupRecord(fixture.recordPath, retired, fixture.host);
            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B, {consented: false});
            const res                                     = await provisionFamilyPublicationTrust({
                setupRoot        : fixture.setupRoot, record: recordB, recordPath: runBPath, target, secretsDir: fixture.layout.secretsDir,
                host             : fixture.host, readLineage: fixture.readLineage,
                applyVerifierBoot: async () => { throw new Error('must not apply boot for retired generation'); },
                generateKeyPair  : () => { throw new Error('must not mint for retired generation'); }
            });
            expect(res).toMatchObject({state: 'refused', code: 'generation-retired', attemptId: 'attempt-retire-1', originRunId: RUN_A});
        });
    });

    test('fail-closed target, input, originRunId, and missing/unreadable origin record refusals with zero writes and zero mints', async () => {
        await withFixture(async fixture => {
            const baseArgs = {
                setupRoot        : fixture.setupRoot, record: fixture.record, recordPath: fixture.recordPath, secretsDir: fixture.layout.secretsDir,
                host             : fixture.host, readLineage: fixture.readLineage,
                applyVerifierBoot: async () => { throw new Error('must never apply boot on refusal'); },
                generateKeyPair  : () => { throw new Error('must never mint on refusal'); }
            };
            const staleGenRecord = withClass9(fixture.record, {
                current: {attemptId: 'attempt-stale-gen', consume: null, generate: {outcome: 'staged', custodyPath: fixture.custodyPath}, issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-stale-gen', originRunId: RUN_A, reserve: {outcome: 'witnessed'}, target: mcTarget},
                retired: []
            });

            for (const [overrides, expected] of [
                [{target: {...target, planeId: 'plane-b'}}, {code: 'target-mismatch'}],
                [{target: {...target, dataRoot: '/srv/other-root'}}, {code: 'target-mismatch'}],
                [{setupRoot: 'relative/setup'}, {code: 'provisioning-input-invalid'}],
                [{secretsDir: 'relative/secrets'}, {code: 'provisioning-input-invalid'}],
                [{issuer: ' bad-issuer'}, {code: 'provisioning-input-invalid'}],
                [{record: {...fixture.record, runId: 'not-a-uuid'}}, {code: 'provisioning-input-invalid'}],
                [{record: staleGenRecord}, {code: 'generation-lineage-missing', attemptId: 'attempt-stale-gen', originRunId: RUN_A}]
            ]) {
                expect(await provisionFamilyPublicationTrust({...baseArgs, target, ...overrides})).toMatchObject({state: 'refused', ...expected});
            }

            expect(await resolveOriginalProvisioningRun({setupRoot: fixture.setupRoot, currentRecord: fixture.record, currentRecordPath: fixture.recordPath, planeLineage: {reservation: {originRunId: 'not-a-uuid'}}, target, fsModule: fs}))
                .toMatchObject({state: 'refused', code: 'origin-run-invalid', originRunId: 'not-a-uuid'});

            const reserveBoot = buildBootDescriptor({attemptId: 'attempt-missing-origin', issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-missing-origin', originRunId: RUN_A, target: mcTarget});
            consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);

            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B, {consented: false});
            for (const [mutateOrigin, code] of [
                [() => fs.rm(fixture.recordPath), 'origin-record-missing'],
                [() => fs.writeFile(fixture.recordPath, '{not valid json', {mode: 0o600}), 'origin-record-unreadable'],
                [() => persistSetupRecord(fixture.recordPath, createSetupRecord({runId: RUN_A, target: {planeId: 'plane-other', dataRoot: '/srv/other'}, recipeVersion: RECIPE_VERSION, now: fixture.host.now}), fixture.host), 'origin-record-target-mismatch']
            ]) {
                await mutateOrigin();
                expect(await provisionFamilyPublicationTrust({...baseArgs, target, record: recordB, recordPath: runBPath})).toMatchObject({state: 'refused', code, originRunId: RUN_A});
            }
        });
    });

    test('private custody fail-closed checks (missing, corrupt, wrong target/issuer/kid/fingerprint, exposed 0o644/0o755 modes, symlink)', async () => {
        await withFixture(async fixture => {
            const kid     = 'gen-custody-1', privKey = mintEd25519Base64Url(), otherSpki = deriveEd25519Spki(mintEd25519Base64Url());
            const inspect = (overrides = {}) => inspectPrivateCustodyFile({filePath: fixture.custodyPath, expectedTarget: mcTarget, expectedIssuer: DEFAULT_PUBLICATION_ISSUER, expectedKid: kid, ...overrides});

            expect(inspect()).toMatchObject({state: 'missing', code: 'custody-missing'});
            expect(writeCustody(fixture.custodyPath, kid, privKey).state).toBe('valid');

            for (const [overrides, code] of [
                [{expectedFingerprint: otherSpki.fingerprint}, 'custody-fingerprint-mismatch'],
                [{expectedTarget: {planeId: 'plane-b', dataRoot: target.dataRoot}}, 'custody-target-mismatch'],
                [{expectedIssuer: 'other-issuer'}, 'custody-issuer-mismatch'],
                [{expectedKid: 'gen-other'}, 'custody-kid-mismatch']
            ]) expect(inspect(overrides)).toMatchObject({state: 'mismatch', code});

            for (const [applyBad, restore, code] of [
                [() => fs.chmod(fixture.custodyPath, 0o644), () => fs.chmod(fixture.custodyPath, 0o600), 'custody-mode-unsafe'],
                [() => fs.chmod(fixture.layout.secretsDir, 0o755), () => fs.chmod(fixture.layout.secretsDir, 0o700), 'custody-mode-unsafe'],
                [() => fs.writeFile(fixture.custodyPath, '{not-json', {mode: 0o600}), null, 'custody-invalid']
            ]) {
                await applyBad();
                expect(inspect()).toMatchObject({state: 'invalid', code});
                if (restore) await restore();
            }

            const linkTarget = path.join(fixture.root, 'outside-custody.json');
            writeCustody(linkTarget, kid, privKey);
            await fs.rm(fixture.custodyPath);
            await fs.symlink(linkTarget, fixture.custodyPath);
            expect(inspect()).toMatchObject({state: 'invalid', code: 'custody-mode-unsafe'});
        });
    });

    test('restore fence in real SQLite MC blocks provisioning with fenced status without clearing fence or minting', async () => {
        await withFixture(async fixture => {
            const reserveBoot = buildBootDescriptor({attemptId: 'attempt-fence-1', issuer: DEFAULT_PUBLICATION_ISSUER, kid: 'gen-fence-1', originRunId: RUN_A, target: mcTarget});
            consumeIdentityPublicationBoot(fixture.db, reserveBoot, mcTarget);
            fixture.setBootText(reserveBoot);
            fixture.db.transaction(() => fenceIdentityPublication(fixture.db, {...mcTarget, operation: 'fixture-restore', source: 'fixture', at: 100})).immediate();

            let   mintCalls = 0;
            const res       = await provisionFamilyPublicationTrust({
                setupRoot        : fixture.setupRoot, record: fixture.record, recordPath: fixture.recordPath, target, secretsDir: fixture.layout.secretsDir,
                host             : fixture.host, readLineage: fixture.readLineage,
                applyVerifierBoot: async () => { throw new Error('must not apply boot while fenced'); },
                generateKeyPair  : () => { mintCalls++; return mintEd25519Base64Url(); }
            });
            expect(res).toMatchObject({state: 'fenced', code: 'publication-restore-fenced'});
            expect(mintCalls).toBe(0);
            expect((await fixture.readLineage()).state).toBe('fenced');
        });
    });

    test('Compose overlay pins private signer secret exclusively to fleet-server and phase-1 defaults on mc-server', async () => {
        const
            composeText = await fs.readFile(composeOverlay, 'utf8'),
            composeTags = ['!override', '!reset'].flatMap(tag => [
                yaml.defineMappingTag(tag, {create: yaml.mapTag.create, addPair: yaml.mapTag.addPair, has: yaml.mapTag.has, keys: yaml.mapTag.keys, get: yaml.mapTag.get}),
                yaml.defineSequenceTag(tag, {create: yaml.seqTag.create, addItem: yaml.seqTag.addItem}),
                yaml.defineScalarTag(tag, {resolve: source => source})
            ]),
            doc         = yaml.load(composeText, {schema: yaml.YAML11_SCHEMA.withTags(composeTags)}),
            services    = doc?.services ?? {},
            secrets     = doc?.secrets ?? {},
            secretName  = 'fleet-identity-publication-signer',
            secretNames = list => (Array.isArray(list) ? list : []).map(item => typeof item === 'string' ? item : item?.source);

        expect(services['fleet-server']?.environment?.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE).toBe('${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE:-}');
        expect(secretNames(services['fleet-server']?.secrets)).toContain(secretName);
        expect(secrets[secretName]?.file).toBe('${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE:-/dev/null}');

        expect(services['mc-server']?.environment?.NEO_IDENTITY_PUBLICATION_BOOT).toBe('${NEO_IDENTITY_PUBLICATION_BOOT:-null}');
        // `:-null`, never `:-`: an empty value fails Memory Core's boot, `null` installs nothing
        expect(services['mc-server']?.environment?.NEO_IDENTITY_PUBLICATION_FOUNDING).toBe('${NEO_IDENTITY_PUBLICATION_FOUNDING:-null}');
        expect(Object.hasOwn(services['mc-server']?.environment ?? {}, 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE')).toBe(false);
        expect(Object.hasOwn(services['mc-server']?.environment ?? {}, 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE')).toBe(false);

        for (const svc of ['mc-server', 'kb-server', 'orchestrator', 'ingress']) {
            expect(secretNames(services[svc]?.secrets), svc).not.toContain(secretName);
            const volumes = Array.isArray(services[svc]?.volumes) ? services[svc].volumes : [];
            expect(volumes.some(v => JSON.stringify(v).includes(secretName)), svc).toBe(false);
        }
    });

    test('recipe asks zero extra credential questions, setupRunRecord rejects privateKey fields, and planeWitnessClient.publicationLineage calls get_identity_publication_lineage', async () => {
        expect(RECIPE_STEPS.filter(step => step.answer === 'file').map(step => step.id)).toEqual(['plane-credential', 'provider-key']);
        const record = createSetupRecord({runId: RUN_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW});
        expect(() => withClass9(record, {current: {generate: {privateKey: 'secret-bytes'}}, retired: []})).toThrow(/forbidden secret material/);
        expect(describeRecordProblem({...record, class9: {current: {nested: {privateKey: 'secret-bytes'}}, retired: []}})).toBe('class9 contains forbidden secret material');

        const toolCalls = [];
        const client    = createPlaneWitnessClient({
            endpoint     : 'http://127.0.0.1:3102', credential: 'pat-token',
            createSession: () => ({
                transport: {terminateSession: async () => {}},
                client   : {
                    connect : async () => {}, close: async () => {},
                    callTool: async ({name, arguments: args}) => { toolCalls.push({name, args}); return {content: [{type: 'text', text: JSON.stringify({state: 'unadmitted', code: 'publication-not-provisioned'})}]}; }
                }
            })
        });
        expect(await client.publicationLineage()).toEqual({state: 'unadmitted', code: 'publication-not-provisioned'});
        expect(await client.publicationSnapshot()).toEqual({state: 'unadmitted', code: 'publication-not-provisioned'});
        expect(toolCalls).toEqual([{name: 'get_identity_publication_lineage', args: {}}, {name: 'get_identity_publication_snapshot', args: {}}]);
        await client.close();
    });

    test('a hand-managed plane gets class 9 through its own carrier and compose files: the reviewed founding input is required, every other line survives, and a matched retry changes no byte', async () => {
        await withFixture(async fixture => {
            const
                handWritten = '# written by its operator\nNEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${HOME}/records\nKB_MODE="as typed"\n',
                layout      = {...fixture.layout, composeFiles: [...fixture.layout.composeFiles, '/retained/target-fragment.yml']},
                upArgs      = [],
                host        = createHost({
                    fsModule: fixture.host.fsModule, platform: fixture.host.platform, uid: fixture.host.uid, now: fixture.host.now,
                    run     : async (command, args, opts) => {
                        if (command === 'docker' && args[0] === 'compose' && args.includes('up')) upArgs.push(args);
                        return fixture.host.run(command, args, opts);
                    }
                }),
                provision   = founding => fixture.runProvision({host, layout, founding, handManaged: true, mintAttemptId: () => 'attempt-hand-1', mintKid: () => 'gen-hand-1'});

            await fs.mkdir(path.dirname(fixture.envPath), {recursive: true});
            await fs.writeFile(fixture.envPath, handWritten, {mode: 0o600});

            expect(await provision(null)).toMatchObject({state: 'refused', code: 'founding-input-required'});
            expect(await provision({seed: {version: 1, entries: [], digest: 'sha256:0'}, sourceRevision: 'x'})).toMatchObject({state: 'refused', code: 'founding-input-invalid'});
            expect(await fs.readFile(fixture.envPath, 'utf8')).toBe(handWritten);
            expect(upArgs).toHaveLength(0);

            const bound = await provision(FOUNDING);
            expect(bound).toMatchObject({state: 'bound', founding: {kind: 'installed', baseline: false, code: null}});

            const carrier = await fs.readFile(fixture.envPath, 'utf8');
            expect(carrier.startsWith(handWritten)).toBe(true);
            expect(parseEnvLines(carrier)).toMatchObject({NEO_IDENTITY_PUBLICATION_FOUNDING: FOUNDING, NEO_IDENTITY_PUBLICATION_BOOT: bound.bootJson, NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE: fixture.custodyPath});
            expect(upArgs).toHaveLength(2);
            for (const args of upArgs) {
                expect(args.filter((arg, index) => args[index - 1] === '-f')).toEqual(layout.composeFiles);
                expect(args[args.indexOf('--env-file') + 1]).toBe(fixture.envPath);
            }
            expect(findReceipt(bound.record, EFFECT_IDS.writeEnv)).toBeFalsy();

            expect(await provision(null)).toMatchObject({state: 'bound', founding: {kind: 'installed'}});
            expect(await fs.readFile(fixture.envPath, 'utf8')).toBe(carrier);
            expect(upArgs).toHaveLength(2);
        });
    });

    test('completion is the founding the plane installed: a Memory Core founding refusal or another digest stays a named refusal behind a bound lineage', async () => {
        await withBoundFixture(async ({fixture}) => {
            const run = readSnapshot => fixture.runProvision({founding: EMPTY_FOUNDING_TEXT, readSnapshot});

            expect(await run(fixture.readSnapshot)).toMatchObject({state: 'bound', founding: {kind: 'installed', baseline: false}});
            expect(await run(async () => ({state: 'unavailable', code: 'founding-history-unreconciled'}))).toMatchObject({state: 'refused', code: 'founding-history-unreconciled'});
            expect(await run(async () => ({state: 'unavailable', code: 'publication-history-unavailable'}))).toMatchObject({state: 'unavailable', code: 'publication-history-unavailable'});
            expect(await run(async () => { throw COLD; })).toMatchObject({state: 'unavailable', code: 'publication-snapshot-unavailable'});

            // a baseline admitted during the run shows another review's provenance: the pre-write read saw none
            const snapshot = await fixture.readSnapshot();
            let   reads    = 0;
            expect(await run(async () => ++reads === 1 ? snapshot : {...snapshot, state: 'available', snapshot: {foundingProvenance: {sourceRevision: 'another-review'}}}))
                .toMatchObject({state: 'refused', code: 'founding-provenance-mismatch'});
            expect(await run(async () => ({...snapshot, state: 'available', snapshot: {foundingProvenance: {sourceRevision: 'empty-founding-seed'}}})))
                .toMatchObject({state: 'bound', founding: {kind: 'installed', baseline: true}});
        });
    });

    test('an input other than the installed founding is refused before any write: another seed, the same seed from another review, or another line than a bound carrier\'s while the snapshot is down', async () => {
        await withBoundFixture(async ({fixture, envPath}) => {
            const
                carrier   = await fs.readFile(envPath, 'utf8'),
                composes  = fixture.composeLog.length,
                available = {...await fixture.readSnapshot(), state: 'available', snapshot: {foundingProvenance: {sourceRevision: 'empty-founding-seed'}}},
                review    = {seed: JSON.parse(EMPTY_FOUNDING_TEXT).seed, sourceRevision: 'another-review'},
                run       = (founding, readSnapshot) => fixture.runProvision({founding, readSnapshot, generateKeyPair: () => { throw new Error('must not mint'); }});

            expect(await run(FOUNDING, fixture.readSnapshot)).toMatchObject({state: 'refused', code: 'founding-source-conflict'});
            expect(await run(FOUNDING, async () => { throw COLD; })).toMatchObject({state: 'refused', code: 'founding-source-conflict'});

            // with the carrier's founding line lost, only the snapshot's provenance tells the review apart
            const withoutFounding = carrier.split('\n').filter(line => !line.startsWith('NEO_IDENTITY_PUBLICATION_FOUNDING=')).join('\n');
            await fs.writeFile(envPath, withoutFounding, {mode: 0o600});
            expect(await run(review, async () => available)).toMatchObject({state: 'refused', code: 'founding-source-conflict'});
            // neither the line nor an observation proves the installed founding: even the matching input waits
            expect(await run(EMPTY_FOUNDING_TEXT, async () => { throw COLD; })).toMatchObject({state: 'unavailable', code: 'publication-snapshot-unavailable'});
            expect(await fs.readFile(envPath, 'utf8')).toBe(withoutFounding);
            await fs.writeFile(envPath, carrier, {mode: 0o600});
            expect(fixture.composeLog).toHaveLength(composes);

            // the installed input itself passes and writes nothing, before a baseline and after it
            expect(await run(EMPTY_FOUNDING_TEXT, fixture.readSnapshot)).toMatchObject({state: 'bound', founding: {kind: 'installed', baseline: false}});
            expect(await run(EMPTY_FOUNDING_TEXT, async () => available)).toMatchObject({state: 'bound', founding: {kind: 'installed', baseline: true}});
            expect(await fs.readFile(envPath, 'utf8')).toBe(carrier);
            expect(fixture.composeLog).toHaveLength(composes);
        });
    });
});

test.describe('familyPublicationProvisioning containment, preservation, and concurrency', () => {
    test('effect-gate containment stops cleanly on blocked earlier effect, failed compose-up, and blocked verify gates with zero publication writes or key generation', async () => {
        for (const gateCase of [
            {
                token: EFFECT_IDS.writeEnv, composeLen: 0,
                prep : async f => ({record: await f.runEffects({effectIds: [EFFECT_IDS.writeSecrets], createPlaneClient: null}), effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null})
            },
            {
                token: EFFECT_IDS.writeSecrets, composeLen: 0,
                prep : async f => {
                    const interrupted = withReceipt(f.record, {effectId: EFFECT_IDS.writeSecrets, outcome: RECEIPT_OUTCOMES.pending, inputDigest: 'pending-secrets-digest', attemptedAt: '2026-12-04T06:00:00.000Z'});
                    await persistSetupRecord(f.recordPath, interrupted, f.host);
                    const evaluation = await f.evaluateHost(interrupted);
                    expect(evaluation.steps.find(s => s.id === EFFECT_IDS.writeSecrets).status).toBe(STEP_STATUSES.reconcileRequired);
                    return {record: interrupted, evaluation, createPlaneClient: null};
                }
            },
            {
                token: EFFECT_IDS.registerForge, composeLen: 1,
                prep : async f => {
                    const rec        = await f.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp], createPlaneClient: null});
                    const evaluation = await f.evaluateHost(rec);
                    expect(evaluation.steps.find(s => s.id === EFFECT_IDS.registerForge).status).toBe(STEP_STATUSES.pending);
                    return {record: rec, evaluation, effectIds: [EFFECT_IDS.verify]};
                }
            },
            {
                token: 'served-plane', composeLen: 1,
                prep : async f => {
                    const rec        = await f.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge], createPlaneClient: null});
                    const evaluation = await f.makeObservers({
                        probe      : async () => ({host: {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'}, guest: null, observed: {}, runningPlane: {project: f.layout.composeProject}}),
                        healthcheck: async () => null
                    }).evaluate(rec);
                    expect(evaluation.steps.find(s => s.id === EFFECT_IDS.registerForge).status).toBe(STEP_STATUSES.ok);
                    expect(evaluation.steps.find(s => s.id === 'served-plane').status).toBe(STEP_STATUSES.failed);
                    return {record: rec, evaluation, effectIds: [EFFECT_IDS.verify]};
                }
            }
        ]) {
            await withFixture(async fixture => {
                const res = await expectBlockedEffects(fixture, {...await gateCase.prep(fixture), expectedToken: gateCase.token, expectedComposeLen: gateCase.composeLen, expectEnvAbsent: gateCase.composeLen === 0, expectNoCustody: true});
                if (gateCase.composeLen === 0) expect(res.class9).toBeUndefined();
            });
        }

        await withFixture(async fixture => {
            let   composeAttempts       = 0, readCallsAtComposeAttempt = 0;
            const {counts, publication} = makeCountedPublication(fixture);
            const failingHost           = createHost({
                fsModule: fixture.host.fsModule, platform: fixture.host.platform, uid: fixture.host.uid, now: fixture.host.now,
                run     : async (command, args, options) => {
                    if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                        composeAttempts++; readCallsAtComposeAttempt = counts.read; throw new Error('simulated docker compose up failure');
                    }
                    return fixture.host.run(command, args, options);
                }
            });
            const res = await fixture.runEffects({host: failingHost, createPlaneClient: null, publication});
            expect(findReceipt(res, EFFECT_IDS.composeUp)?.outcome).toBe(RECEIPT_OUTCOMES.failed);
            expect(composeAttempts).toBe(1);
            expect(counts.read).toBe(1);
            expect(counts.read - readCallsAtComposeAttempt).toBe(0);
            expect(counts.mint).toBe(0);
            expect(fsSync.existsSync(fixture.custodyPath)).toBe(false);
            expect(await fs.readFile(fixture.envPath, 'utf8')).not.toContain('NEO_IDENTITY_PUBLICATION_BOOT');
            expect(res.class9).toBeUndefined();
        });

        // the primary store is measured only for a request that can provision: a blocked compose-up asks the host nothing
        await withFixture(async fixture => {
            const probes  = [],
                  probing = createHost({
                      fsModule: fixture.host.fsModule, platform: fixture.host.platform, uid: fixture.host.uid, now: fixture.host.now,
                      run     : async (command, args, options) => {
                          command === 'docker' && args[0] === 'volume' && probes.push(args.join(' '));
                          return fixture.host.run(command, args, options);
                      }
                  }),
                  record  = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets], createPlaneClient: null});

            await expectBlockedEffects(fixture, {record, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null, host: probing,
                expectedToken: EFFECT_IDS.writeEnv, expectedComposeLen: 0, expectEnvAbsent: true, expectNoCustody: true});
            expect(probes, 'a blocked compose-up measures nothing').toEqual([]);

            await fixture.runEffects({record, effectIds: [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp], createPlaneClient: null, host: probing,
                publication: makeCountedPublication(fixture).publication});
            expect(probes.length, 'an admitted cold compose-up measures the primary store').toBeGreaterThan(0);
        });
    });

    test('preserves bound .env byte-for-byte and refuses before write-env/compose-up on missing/mismatched custody or malformed carrier, returning absent only on genuine first provisioning', async () => {
        await withFixture(async fixture => {
            expect(inspectPreservedPublicationEnv({envFile: fixture.envPath, target, secretsDir: fixture.layout.secretsDir, record: fixture.record}))
                .toEqual({code: null, env: null, reason: null, state: 'absent'});

            const boundRecord = await fixture.runEffects({publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, mintAttemptId: () => 'attempt-preserve-1', mintKid: () => 'gen-preserve-1'}});
            expect(boundRecord.class9.current.consume.outcome).toBe('consumed');

            const boundEnvBytes                           = await fs.readFile(fixture.envPath), custodyBackup = await fs.readFile(fixture.custodyPath), composeCount0 = fixture.composeLog.length;
            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B, {preset: 'local-full'});
            const malformedText                           = boundEnvBytes.toString('utf8').replace(/^NEO_IDENTITY_PUBLICATION_BOOT=.*$/m, 'NEO_IDENTITY_PUBLICATION_BOOT={not-valid-json');
            const malformedBytes                          = Buffer.from(malformedText, 'utf8');

            for (const c of [
                {mutate: () => fs.rm(fixture.custodyPath), code: 'custody-missing', bytes: boundEnvBytes, runB: true},
                {mutate: () => { writeCustody(fixture.custodyPath, 'gen-preserve-1'); }, code: 'custody-fingerprint-mismatch', bytes: boundEnvBytes, runB: true},
                {mutate: async () => { await fs.writeFile(fixture.custodyPath, custodyBackup, {mode: 0o600}); await fs.writeFile(fixture.envPath, malformedText, {mode: 0o600}); }, code: 'carrier-publication-malformed', bytes: malformedBytes, runB: true},
                // a founding payload Memory Core would refuse, or one without the trust it was written beside
                {mutate: () => fs.writeFile(fixture.envPath, boundEnvBytes.toString('utf8').replace(/^NEO_IDENTITY_PUBLICATION_FOUNDING=.*$/m, 'NEO_IDENTITY_PUBLICATION_FOUNDING={"seed":{},"sourceRevision":"x"}'), {mode: 0o600}), code: 'carrier-publication-malformed'},
                {mutate: () => fs.writeFile(fixture.envPath, `NEO_IDENTITY_PUBLICATION_FOUNDING=${EMPTY_FOUNDING_TEXT}\n`, {mode: 0o600}), code: 'carrier-publication-malformed'},
                {mutate: () => fs.writeFile(fixture.envPath, `NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=${fixture.custodyPath}\nNEO_IDENTITY_PUBLICATION_BOOT=null\n`, {mode: 0o600}), code: 'carrier-publication-malformed'},
                {mutate: () => fs.writeFile(fixture.envPath, 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE=\nNEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=/dev/null\nNEO_IDENTITY_PUBLICATION_BOOT=null\n', {mode: 0o600}), code: 'carrier-missing-with-existing-custody'}
            ]) {
                await c.mutate();
                expect(inspectPreservedPublicationEnv({envFile: fixture.envPath, target, secretsDir: fixture.layout.secretsDir, record: recordB})).toMatchObject({state: 'refused', code: c.code, env: null});
                if (c.runB) await expectBlockedEffects(fixture, {record: recordB, recordPath: runBPath, expectedToken: c.code, expectedComposeLen: composeCount0, expectedEnvBytes: c.bytes});
            }

            await fs.rm(fixture.custodyPath);
            expect(inspectPreservedPublicationEnv({envFile: fixture.envPath, target, secretsDir: fixture.layout.secretsDir, record: recordB}))
                .toEqual({code: null, env: null, reason: null, state: 'absent'});
        });
    });

    test('normal fresh-run update settles write-env and compose-up to ok through productionObservers + evaluateRecipe and verifies fresh consumed-generation agreement (with negative mismatch control)', async () => {
        await withBoundFixture(async ({fixture, custodyPath, envPath}) => {
            const boundEnvBefore                          = parseEnvLines(await fs.readFile(envPath, 'utf8'));
            const boundBootBefore                         = boundEnvBefore.NEO_IDENTITY_PUBLICATION_BOOT, boundSignerHost = boundEnvBefore.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE;
            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B, {desktopWake: 'enabled'});
            const {observers, evaluate: evaluateReal}     = fixture.makeObservers({healthcheck: async () => ({plane: {id: target.planeId, dataRoot: target.dataRoot}, status: 'healthy'})});
            const reportsB                                = [];

            const updatedB = await fixture.runEffects({
                record: recordB, recordPath: runBPath, evaluate: evaluateReal, effectIds: [EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp],
                report: msg => reportsB.push(msg), publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: () => { throw new Error('normal update must never re-mint bound trust'); }}
            });
            expect(reportsB).toEqual([]);

            const settledEval = await evaluateReal(updatedB), writeEnvStep = settledEval.steps.find(s => s.id === EFFECT_IDS.writeEnv), composeStep = settledEval.steps.find(s => s.id === EFFECT_IDS.composeUp);
            expect(writeEnvStep).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(writeEnvStep.earlierInput).toBeUndefined();
            expect(composeStep).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(composeStep.earlierInput).toBeUndefined();
            expect(findReceipt(updatedB, EFFECT_IDS.writeEnv).inputKey).toBe((await observers.envCarrier(target, {record: updatedB})).inputKey);
            expect(findReceipt(updatedB, EFFECT_IDS.composeUp).inputKey).toBe((await observers.runningPlane(target, {record: updatedB})).inputKey);

            const envAfterRunB = parseEnvLines(await fs.readFile(envPath, 'utf8'));
            expectBoundEnv(envAfterRunB, boundBootBefore, boundSignerHost);
            expect(envAfterRunB.NEO_WAKE_RECEIVER_RECORDS_HOST_DIR).toBe(path.join(fixture.stateRoot, 'wake-receiver', 'records'));

            const staleCarrierText = (await fs.readFile(envPath, 'utf8')).split(/\r?\n/)
                .filter(l => !l.startsWith('NEO_IDENTITY_PUBLICATION_') && !l.startsWith('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=') && !l.startsWith('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE='))
                .join('\n');
            await fs.writeFile(envPath, staleCarrierText, {mode: 0o600});

            // the carrier lost its founding: a different seed than the installed one is refused before any write
            expect(await fixture.runProvision({record: updatedB, recordPath: runBPath, generateKeyPair: () => { throw new Error('must not mint'); }}))
                .toMatchObject({state: 'refused', code: 'founding-source-conflict'});
            expect(await fs.readFile(envPath, 'utf8')).toBe(staleCarrierText);

            const liveBound         = await fixture.readLineage();
            let   lineageCall       = 0;
            const mismatchedSyncRes = await fixture.runProvision({
                record         : updatedB, recordPath: runBPath, founding: EMPTY_FOUNDING_TEXT,
                readLineage    : async () => ++lineageCall === 1 ? liveBound : {...liveBound, reservation: {...liveBound.reservation, kid: 'gen-stale-mismatch'}},
                generateKeyPair: () => { throw new Error('sync must not mint'); }
            });
            expect(lineageCall).toBe(2);
            expect(mismatchedSyncRes).toMatchObject({state: 'refused', code: 'bound-sync-witness-mismatch'});

            await fs.writeFile(envPath, staleCarrierText, {mode: 0o600});
            const syncedRes = await fixture.runProvision({record: updatedB, recordPath: runBPath, founding: EMPTY_FOUNDING_TEXT, readLineage: async () => liveBound, generateKeyPair: () => { throw new Error('sync must not mint'); }});
            expect(syncedRes).toMatchObject({state: 'bound', kid: 'gen-settle-1', head: liveBound.head, fingerprint: liveBound.fingerprint, founding: {kind: 'installed'}});
            expect(fsSync.existsSync(custodyPath)).toBe(true);
            expect(parseEnvLines(await fs.readFile(envPath, 'utf8'))).toMatchObject({NEO_IDENTITY_PUBLICATION_BOOT: boundBootBefore, NEO_IDENTITY_PUBLICATION_FOUNDING: EMPTY_FOUNDING_TEXT});
        }, {attemptId: 'attempt-settle-1', kid: 'gen-settle-1'});
    });

    test('writePrivateCustodyFile refuses overwrite with custody-already-exists and concurrent RUN_B/RUN_C recovery serializes create-once to 1 generation, 1 dispatch, and identical bound state', async () => {
        await withFixture(async fixtureA => {
            expect(writeCustody(fixtureA.custodyPath, 'gen-direct-1').state).toBe('valid');
            const beforeBytes = await fs.readFile(fixtureA.custodyPath);
            let   caught      = null;
            try { writeCustody(fixtureA.custodyPath, 'gen-direct-1'); } catch (error) { caught = error; }
            expect(caught?.code).toBe('custody-already-exists');
            expect((await fs.readFile(fixtureA.custodyPath)).equals(beforeBytes)).toBe(true);
            expect(await fs.readdir(fixtureA.layout.secretsDir)).toEqual([PUBLICATION_SIGNER_SECRET_NAME]);
        });

        await withFixture(async fixtureB => {
            const attemptId                                                                          = 'attempt-concurrent-1', kid = 'gen-concurrent-1';
            const {custodyPath}                                                                      = await seedReservedOrigin(fixtureB, {attemptId, kid});
            const [{record: recordB, recordPath: runBPath}, {record: recordC, recordPath: runCPath}] = await Promise.all([
                fixtureB.createRun(RUN_B, {consented: false}), fixtureB.createRun(RUN_C, {consented: false})
            ]);

            let   generateDispatches = 0, mintCalls = 0, winnerCustodyBytes = null;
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
            expect(resC).toMatchObject({state: 'bound', originRunId: RUN_A, kid, fingerprint: resB.fingerprint, head: resB.head});
        });
    });

    test('verify-only, write-env-only, observed-only foreign, legacy unrecorded-input, mismatched-key, and unbound single compose-up perform zero publication writes or custody changes', async () => {
        const runIsolatedEnvCheck = async (fixture, {record, recordPath = fixture.recordPath, evaluation, effectId, createPlaneClient, expectedComposeDelta, expectedEnvDelta, expectedReads, expectReceipt = true}) => {
            const envBytesBefore        = await fs.readFile(fixture.envPath), envLogLenBefore = fixture.envLog.length, composeLenBefore = fixture.composeLog.length, reports = [];
            let   envWriteCalls         = 0;
            const {counts, publication} = makeCountedPublication(fixture);
            const after                 = await fixture.runEffects({
                record, recordPath, host: createSpiedHost(fixture.host, {envPath: fixture.envPath, onEnvWrite: () => { envWriteCalls++; }}),
                evaluation, effectIds: [effectId], report: msg => reports.push(msg), createPlaneClient, publication
            });
            expect(reports).toEqual([]);
            if (expectReceipt) expect(findReceipt(after, effectId)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(envWriteCalls).toBe(0);
            expect(counts.mint).toBe(0);
            expect(counts.read).toBe(expectedReads);
            expect(fixture.envLog).toHaveLength(envLogLenBefore + expectedEnvDelta);
            expect(fixture.composeLog).toHaveLength(composeLenBefore + expectedComposeDelta);
            expect((await fs.readFile(fixture.envPath)).equals(envBytesBefore)).toBe(true);
            expect(fsSync.existsSync(fixture.custodyPath)).toBe(false);
            expect(after.class9).toBeUndefined();
        };

        // 1. verify-only on an unprovisioned ready plane performs zero publication writes or custody changes
        await withFixture(async fixture => {
            const readyRecord = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge], createPlaneClient: null});
            expect(fixture.composeLog).toHaveLength(1);
            expect(readyRecord.class9).toBeUndefined();
            const readyEval = await fixture.evaluateHost(readyRecord);
            for (const stepId of [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp, EFFECT_IDS.registerForge, 'served-plane', 'validation']) {
                expect(readyEval.steps.find(s => s.id === stepId)?.status).toBe(STEP_STATUSES.ok);
            }
            await runIsolatedEnvCheck(fixture, {record: readyRecord, evaluation: readyEval, effectId: EFFECT_IDS.verify, createPlaneClient: fixture.planeClientFactory, expectedComposeDelta: 0, expectedEnvDelta: 0, expectedReads: 0});
        });

        // 2. write-env-only never provisions class-9 trust
        await withFixture(async fixture => {
            const preEnv                = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets], createPlaneClient: null});
            const {counts, publication} = makeCountedPublication(fixture);
            const afterEnv              = await fixture.runEffects({record: preEnv, effectIds: [EFFECT_IDS.writeEnv], createPlaneClient: null, publication});
            expect(findReceipt(afterEnv, EFFECT_IDS.writeEnv)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(counts.mint).toBe(0);
            expect(fsSync.existsSync(fixture.custodyPath)).toBe(false);
            expect(afterEnv.class9).toBeUndefined();
        });

        // 3. Observed-only foreign host (write-env ok with no receipt in this bound run) stays read-only on single compose-up (pending & already-ok)
        await withFixture(async fixture => {
            await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv], createPlaneClient: null});
            const {record: foreignRun, recordPath: foreignPath} = await fixture.createRun(RUN_B);
            const foreignEval                                   = await fixture.evaluateHost(foreignRun);
            expect(foreignEval.binding).toBe('bound');
            expect(foreignEval.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: null});
            await runIsolatedEnvCheck(fixture, {record: foreignRun, recordPath: foreignPath, evaluation: foreignEval, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 1, expectedEnvDelta: 1, expectedReads: 1});
            expect(fixture.composeLog[0].bootText).toBeNull();

            // Already-ok compose-up on observed-only foreign host also stays strictly read-only
            const {record: foreignRun2, recordPath: foreignPath2} = await fixture.createRun(RUN_C);
            const foreignEval2                                    = await fixture.evaluateHost(foreignRun2);
            expect(foreignEval2.steps.find(s => s.id === EFFECT_IDS.composeUp)).toMatchObject({status: STEP_STATUSES.ok, receipt: null});
            await runIsolatedEnvCheck(fixture, {record: foreignRun2, recordPath: foreignPath2, evaluation: foreignEval2, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 0, expectedEnvDelta: 0, expectedReads: 0, expectReceipt: false});
        });

        // 4. Accepted legacy write-env receipt without recorded input key, mismatched carrier key, and unbound evaluations stay read-only
        await withFixture(async fixture => {
            const preCompose = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv], createPlaneClient: null});
            const legacyRec  = structuredClone(preCompose);
            const envIdx     = legacyRec.receipts.findIndex(r => r.effectId === EFFECT_IDS.writeEnv);
            delete legacyRec.receipts[envIdx].inputKey;
            delete legacyRec.receipts[envIdx].inputDigest;
            await persistSetupRecord(fixture.recordPath, legacyRec, fixture.host);
            const legacyEval = await fixture.evaluateHost(legacyRec);
            expect(legacyEval.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(legacyEval.steps.find(s => s.id === EFFECT_IDS.writeEnv).reason).toContain('input not recorded');
            await runIsolatedEnvCheck(fixture, {record: legacyRec, evaluation: legacyEval, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 1, expectedEnvDelta: 1, expectedReads: 1});

            const mismatchedRec = structuredClone(preCompose);
            mismatchedRec.receipts[envIdx].inputKey    = 'stale-carrier-key';
            mismatchedRec.receipts[envIdx].inputDigest = 'stale-carrier-key';
            await persistSetupRecord(fixture.recordPath, mismatchedRec, fixture.host);
            const syntheticOkEval = {...await fixture.evaluateHost(preCompose), steps: (await fixture.evaluateHost(preCompose)).steps.map(s => s.id === EFFECT_IDS.composeUp ? {...s, status: STEP_STATUSES.ok} : s)};
            await runIsolatedEnvCheck(fixture, {record: mismatchedRec, evaluation: syntheticOkEval, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 0, expectedEnvDelta: 0, expectedReads: 0, expectReceipt: false});

            await persistSetupRecord(fixture.recordPath, preCompose, fixture.host);
            await runIsolatedEnvCheck(fixture, {record: preCompose, evaluation: {...syntheticOkEval, binding: 'target-mismatch'}, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 0, expectedEnvDelta: 0, expectedReads: 0, expectReceipt: false});
            await runIsolatedEnvCheck(fixture, {record: preCompose, evaluation: {...syntheticOkEval, recipeVersion: preCompose.recipeVersion + 1}, effectId: EFFECT_IDS.composeUp, createPlaneClient: null, expectedComposeDelta: 0, expectedEnvDelta: 0, expectedReads: 0, expectReceipt: false});
        });
    });

    test('single compose-up after accepted write-env in the same bound run provisions class-9 trust on both pending and already-ok compose-up branches, and converges across interrupted phase-specific carrier retries', async () => {
        // 1. Pending compose-up after accepted write-env in the same bound run
        await withFixture(async fixture => {
            const preCompose = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv], createPlaneClient: null});
            expect(preCompose.class9).toBeUndefined();
            const reports = [];
            const bound   = await fixture.runEffects({
                record     : preCompose, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                report     : msg => reports.push(msg),
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, founding: FOUNDING, mintAttemptId: () => 'attempt-single-pending', mintKid: () => 'gen-single-pending'}
            });
            expect(reports).toEqual([]);
            expect(bound.class9.current.consume.outcome).toBe('consumed');
            expect(bound.class9.failure).toBeUndefined();
            expect(fsSync.existsSync(fixture.custodyPath)).toBe(true);
            expect((await fs.stat(fixture.custodyPath)).mode & 0o777).toBe(0o600);
            expectBoundEnv(parseEnvLines(await fs.readFile(fixture.envPath, 'utf8')), fixture.getBootText(), fixture.custodyPath);
            const settled = await fixture.evaluateHost(bound);
            expect(settled.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(settled.steps.find(s => s.id === EFFECT_IDS.composeUp)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
        });

        // 2. Already-ok compose-up after accepted write-env in the same bound run still writes carrier, recomposes, and binds
        await withFixture(async fixture => {
            const alreadyUp = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv, EFFECT_IDS.composeUp], createPlaneClient: null});
            expect(alreadyUp.class9).toBeUndefined();
            const preEval = await fixture.evaluateHost(alreadyUp);
            expect(preEval.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(preEval.steps.find(s => s.id === EFFECT_IDS.composeUp)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            const composeCountBefore = fixture.composeLog.length, reports = [];

            const bound = await fixture.runEffects({
                record     : alreadyUp, evaluation: preEval, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                report     : msg => reports.push(msg),
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, founding: FOUNDING, mintAttemptId: () => 'attempt-single-ok', mintKid: () => 'gen-single-ok'}
            });
            expect(reports).toEqual([]);
            expect(fixture.composeLog.length).toBeGreaterThan(composeCountBefore);
            expect(bound.class9.current.consume.outcome).toBe('consumed');
            expect(bound.class9.failure).toBeUndefined();
            expectBoundEnv(parseEnvLines(await fs.readFile(fixture.envPath, 'utf8')), fixture.getBootText(), fixture.custodyPath);
        });

        // 3. Interrupted publication retry with effectIds: ['compose-up'] across Phase 1 reserve and Phase 2 bind carrier changes
        await withFixture(async fixture => {
            const preCompose        = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv], createPlaneClient: null});
            let   failOnBootCompose = true, mintCalls = 0;
            const countedMint       = async () => { mintCalls++; return mintEd25519Base64Url(); };
            const interruptHost     = createHost({
                fsModule: fixture.host.fsModule, platform: fixture.host.platform, uid: fixture.host.uid, now: fixture.host.now,
                run     : async (command, args, opts) => {
                    if (command === 'docker' && args[0] === 'compose' && args.includes('up') && failOnBootCompose) {
                        const envText = await fs.readFile(fixture.envPath, 'utf8').catch(() => '');
                        if (envText.includes('NEO_IDENTITY_PUBLICATION_BOOT=')) {
                            failOnBootCompose = false;
                            throw new Error('simulated phase-1 reserve compose interruption');
                        }
                    }
                    return fixture.host.run(command, args, opts);
                }
            });

            // Attempt 1: brings up C0, writes Phase-1 C1_reserve carrier, fails on Phase-1 compose-up
            const interruptedPhase1 = await fixture.runEffects({
                record     : preCompose, host: interruptHost, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: countedMint, mintAttemptId: () => 'attempt-retry-1', mintKid: () => 'gen-retry-1'}
            });
            expect(interruptedPhase1.class9.current.reserve.outcome).toBe('failed');
            expect(interruptedPhase1.class9.current.generate).toBeNull();
            expect(interruptedPhase1.class9.failure).toMatchObject({code: 'publication-compose-failed'});
            expect(parseEnvLines(await fs.readFile(fixture.envPath, 'utf8')).NEO_IDENTITY_PUBLICATION_BOOT).toBeTruthy();
            expect(mintCalls).toBe(0);

            // Attempt 2: resumes with effectIds: ['compose-up'] on C1_reserve, witnesses reserve, stages Phase-2 custody + C2_bind carrier, then interrupts on Phase-2 compose-up
            let   failOnPhase2Compose = true;
            const interruptPhase2Host = createHost({
                fsModule: fixture.host.fsModule, platform: fixture.host.platform, uid: fixture.host.uid, now: fixture.host.now,
                run     : async (command, args, opts) => {
                    if (command === 'docker' && args[0] === 'compose' && args.includes('up') && failOnPhase2Compose) {
                        const envText = await fs.readFile(fixture.envPath, 'utf8').catch(() => '');
                        if (envText.includes(`NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=${fixture.custodyPath}`)) {
                            failOnPhase2Compose = false;
                            throw new Error('simulated phase-2 bind compose interruption');
                        }
                    }
                    return fixture.host.run(command, args, opts);
                }
            });
            const interruptedPhase2 = await fixture.runEffects({
                record     : interruptedPhase1, host: interruptPhase2Host, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: countedMint, mintAttemptId: () => 'attempt-retry-1', mintKid: () => 'gen-retry-1'}
            });
            expect(interruptedPhase2.class9.current.reserve.outcome).toBe('witnessed');
            expect(interruptedPhase2.class9.current.generate.outcome).toBe('staged');
            expect(interruptedPhase2.class9.current.consume.outcome).toBe('failed');
            expect(interruptedPhase2.class9.failure).toMatchObject({code: 'publication-compose-failed'});
            expect(mintCalls).toBe(1);

            // Attempt 3: resumes with effectIds: ['compose-up'] on C2_bind without re-minting and converges to bound
            const reports3   = [];
            const boundFinal = await fixture.runEffects({
                record     : interruptedPhase2, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                report     : msg => reports3.push(msg),
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: () => { throw new Error('must not re-mint on phase-2 retry'); }}
            });
            expect(reports3).toEqual([]);
            expect(mintCalls).toBe(1);
            expect(boundFinal.class9.current.consume.outcome).toBe('consumed');
            expect(boundFinal.class9.failure).toBeUndefined();
            expectBoundEnv(parseEnvLines(await fs.readFile(fixture.envPath, 'utf8')), fixture.getBootText(), fixture.custodyPath);
            const settledEval = await fixture.evaluateHost(boundFinal);
            expect(settledEval.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            expect(settledEval.steps.find(s => s.id === EFFECT_IDS.composeUp)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
        });

        // 4. Thrown receipt persistence during Phase-1 compose-up preserves accepted write-env + durable pending compose-up receipts for reconciliation (both readable and unreadable disk recovery)
        for (const simulateUnreadableAfterThrow of [false, true]) {
            await withFixture(async fixture => {
                const preCompose     = await fixture.runEffects({effectIds: [EFFECT_IDS.writeSecrets, EFFECT_IDS.writeEnv], createPlaneClient: null});
                const resolvedRecord = path.resolve(fixture.recordPath);
                const baseFs         = fixture.host.fsModule;
                let   throwFinalSave = true, failReadsAfterThrow = false, renamesAfterThrow = 0, mintCalls = 0;
                const countedMint    = async () => { mintCalls++; return mintEd25519Base64Url(); };

                const persistenceThrowHost = createHost({
                    fsModule: {
                        ...baseFs,
                        readFile: async (filePath, encoding) => {
                            if (failReadsAfterThrow && path.resolve(filePath) === resolvedRecord) {
                                throw Object.assign(new Error('simulated transient record read error'), {code: 'EIO'});
                            }
                            return baseFs.readFile(filePath, encoding);
                        },
                        rename: async (src, dst) => {
                            if (path.resolve(dst) === resolvedRecord) {
                                if (!throwFinalSave && simulateUnreadableAfterThrow) {
                                    renamesAfterThrow++;
                                }
                                if (throwFinalSave) {
                                    const candidate    = JSON.parse(await baseFs.readFile(src, 'utf8'));
                                    const currentDisk  = JSON.parse(await baseFs.readFile(resolvedRecord, 'utf8'));
                                    const envRec       = findReceipt(candidate, EFFECT_IDS.writeEnv);
                                    const composeRec   = findReceipt(candidate, EFFECT_IDS.composeUp);
                                    const prevCompose  = findReceipt(currentDisk, EFFECT_IDS.composeUp);
                                    const hasPhase1Env = (await baseFs.readFile(fixture.envPath, 'utf8').catch(() => '')).includes('NEO_IDENTITY_PUBLICATION_BOOT=');
                                    if (hasPhase1Env && envRec?.outcome === RECEIPT_OUTCOMES.accepted &&
                                        prevCompose?.outcome === RECEIPT_OUTCOMES.pending &&
                                        composeRec?.outcome === RECEIPT_OUTCOMES.accepted) {
                                        throwFinalSave      = false;
                                        failReadsAfterThrow = simulateUnreadableAfterThrow;
                                        throw Object.assign(new Error('simulated record persistence failure after pending compose receipt'), {code: 'EIO'});
                                    }
                                }
                            }
                            return baseFs.rename(src, dst);
                        }
                    },
                    now     : fixture.host.now,
                    platform: fixture.host.platform,
                    run     : fixture.host.run,
                    uid     : fixture.host.uid
                });

                const reports1 = [];
                await fixture.runEffects({
                    record     : preCompose, host: persistenceThrowHost, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                    report     : msg => reports1.push(msg),
                    publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: countedMint, mintAttemptId: () => 'attempt-persist-throw', mintKid: () => 'gen-persist-throw'}
                });

                expect(throwFinalSave).toBe(false);
                expect(reports1).toHaveLength(1);
                expect(mintCalls).toBe(0);

                // Durable disk record MUST retain BOTH the Phase-1 accepted write-env receipt AND the pending compose-up receipt
                const diskAfterThrow = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
                const envReceipt     = findReceipt(diskAfterThrow, EFFECT_IDS.writeEnv);
                const composeReceipt = findReceipt(diskAfterThrow, EFFECT_IDS.composeUp);
                expect(envReceipt?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
                expect(envReceipt?.inputKey).not.toBe(findReceipt(preCompose, EFFECT_IDS.writeEnv)?.inputKey);
                expect(composeReceipt?.outcome).toBe(RECEIPT_OUTCOMES.pending);

                if (simulateUnreadableAfterThrow) {
                    expect(renamesAfterThrow).toBe(0);
                    expect(diskAfterThrow.class9.current.reserve.outcome).toBe('dispatched');
                } else {
                    expect(diskAfterThrow.class9.current.reserve.outcome).toBe('failed');
                    expect(diskAfterThrow.class9.failure?.code).toBe('reserve-apply-failed');
                }

                // Evaluation sees the preserved pending compose-up receipt as reconcileRequired; settlePending reconciles it from live observation before the next single compose-up attempt converges to bound
                const interruptedEval = await fixture.evaluateHost(diskAfterThrow);
                expect(interruptedEval.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
                expect(interruptedEval.steps.find(s => s.id === EFFECT_IDS.composeUp)).toMatchObject({status: STEP_STATUSES.reconcileRequired, receipt: RECEIPT_OUTCOMES.pending});
                const reconciled = await settlePending({record: diskAfterThrow, recordPath: fixture.recordPath, host: fixture.host, evaluation: interruptedEval});
                expect(findReceipt(reconciled, EFFECT_IDS.composeUp)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);

                const reports2   = [];
                const boundRetry = await fixture.runEffects({
                    record     : reconciled, effectIds: [EFFECT_IDS.composeUp], createPlaneClient: null,
                    report     : msg => reports2.push(msg),
                    publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, generateKeyPair: countedMint, mintAttemptId: () => 'attempt-persist-throw', mintKid: () => 'gen-persist-throw'}
                });

                expect(reports2).toEqual([]);
                expect(mintCalls).toBe(1);
                expect(boundRetry.class9.current.consume.outcome).toBe('consumed');
                expect(boundRetry.class9.failure).toBeUndefined();
                expectBoundEnv(parseEnvLines(await fs.readFile(fixture.envPath, 'utf8')), fixture.getBootText(), fixture.custodyPath);
                const convergedEval = await fixture.evaluateHost(boundRetry);
                expect(convergedEval.steps.find(s => s.id === EFFECT_IDS.writeEnv)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
                expect(convergedEval.steps.find(s => s.id === EFFECT_IDS.composeUp)).toMatchObject({status: STEP_STATUSES.ok, receipt: RECEIPT_OUTCOMES.accepted});
            });
        }
    });

    test('fresh run after lost .env refuses before write-env and compose-up across custody-present, bound-lineage, and running-plane-unavailable cases', async () => {
        await withBoundFixture(async ({fixture, custodyPath, envPath}) => {
            await fs.rm(envPath);
            const composeLen0   = fixture.composeLog.length, {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B);
            let   envWriteCalls = 0;
            const spyHost       = createSpiedHost(fixture.host, {envPath, onEnvWrite: () => { envWriteCalls++; }});
            const evaluateC     = fixture.makeObservers({
                host       : spyHost, probe: async () => ({host: {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'}, guest: null, observed: {}, runningPlane: {project: fixture.layout.composeProject}}),
                healthcheck: async () => { throw COLD; }
            }).evaluate;

            for (const c of [
                {expectedPreserved: {state: 'refused', code: 'carrier-missing-with-existing-custody', env: null}, expectedToken: 'carrier-missing-with-existing-custody', expectedReads: 0},
                {before: () => fs.rm(custodyPath), expectedPreserved: {code: null, env: null, reason: null, state: 'absent'}, expectedToken: 'bound', expectedReads: 1},
                {
                    readLineage: async () => ({state: 'unavailable', target: mcTarget, code: 'plane-lineage-unavailable'}),
                    buildEval  : async () => {
                        const evalC = await evaluateC(recordB);
                        expect(evalC.steps.find(s => s.id === EFFECT_IDS.composeUp)?.observed?.present).toBe(true);
                        expect(evalC.steps.find(s => s.id === 'served-plane')?.status).toBe(STEP_STATUSES.unknown);
                        return {evaluation: evalC, evaluate: evaluateC};
                    },
                    expectedToken: 'plane-lineage-unavailable', expectedReads: 1
                }
            ]) {
                if (c.before) await c.before();
                if (c.expectedPreserved) expect(inspectPreservedPublicationEnv({envFile: envPath, target, secretsDir: fixture.layout.secretsDir, record: recordB})).toMatchObject(c.expectedPreserved);
                const evalOpts = c.buildEval ? await c.buildEval() : {};
                const res      = await expectBlockedEffects(fixture, {
                    record     : recordB, recordPath: runBPath, host: spyHost, ...evalOpts,
                    readLineage: c.readLineage, expectedToken: c.expectedToken, expectedComposeLen: composeLen0, expectedReads: c.expectedReads, expectEnvAbsent: true
                });
                expect(envWriteCalls).toBe(0);
                expect(findReceipt(res, EFFECT_IDS.writeEnv)).toBeNull();
                expect(findReceipt(res, EFFECT_IDS.composeUp)).toBeNull();
            }
        }, {attemptId: 'attempt-lost-env', kid: 'gen-lost-env'});
    });

    test('a stopped plane after lost .env and custody writes nothing on an implied seed unless its primary store is measured absent; a reviewed founding still may write', async () => {
        await withBoundFixture(async ({fixture, custodyPath, envPath}) => {
            await fs.rm(envPath);
            await fs.rm(custodyPath);
            const
                composeLen0  = fixture.composeLog.length,
                labels       = JSON.stringify({'com.docker.compose.project': fixture.layout.composeProject, 'com.docker.compose.volume': 'shared-sqlite-data'}),
                stored       = args => ({stdout: args[1] === 'ls' ? `${fixture.layout.composeProject}_shared-sqlite-data\n` : labels, stderr: ''}),
                daemonDown   = () => { throw Object.assign(new Error('Cannot connect to the Docker daemon'), {code: 'ECONNREFUSED'}); },
                unavailable  = async () => ({state: 'unavailable', target: mcTarget, code: 'plane-lineage-unavailable'}),
                stoppedPlane = volume => {
                    // nothing runs: no container, no placement-probe plane, no healthcheck answer; only the volume answers
                    const host = createHost({
                        fsModule: fixture.host.fsModule, platform: fixture.host.platform, uid: fixture.host.uid, now: fixture.host.now,
                        run     : async (command, args, options) => command === 'docker' && args[0] === 'ps' ? {stdout: '', stderr: ''}
                            : command === 'docker' && args[0] === 'volume' ? volume(args) : fixture.host.run(command, args, options)
                    });
                    const {evaluate} = fixture.makeObservers({
                        host,
                        probe      : async () => ({host: {complete: true, availableBytes: 64 * 1024 ** 3, pressure: 'ok'}, guest: null, observed: {}, runningPlane: null}),
                        healthcheck: async () => { throw COLD; }
                    });
                    return {host, evaluate};
                };

            const {record: recordB, recordPath: runBPath} = await fixture.createRun(RUN_B);

            for (const volume of [stored, daemonDown]) {
                const {host, evaluate} = stoppedPlane(volume), evaluation = await evaluate(recordB);
                expect(evaluation.steps.find(s => s.id === EFFECT_IDS.composeUp)?.status).not.toBe(STEP_STATUSES.ok);
                expect(evaluation.steps.find(s => s.id === 'served-plane')?.status).not.toBe(STEP_STATUSES.ok);
                const res = await expectBlockedEffects(fixture, {
                    record     : recordB, recordPath: runBPath, host, evaluation, evaluate,
                    readLineage: unavailable, expectedToken: 'founding-input-required', expectedComposeLen: composeLen0, expectedReads: 1, expectEnvAbsent: true
                });
                expect(findReceipt(res, EFFECT_IDS.writeEnv)).toBeNull();
                expect(findReceipt(res, EFFECT_IDS.composeUp)).toBeNull();
            }

            // the operator's reviewed input passes the gate; the installed founding still guards what it may install
            const {record: recordC, recordPath: runCPath} = await fixture.createRun(RUN_C), {host, evaluate} = stoppedPlane(stored);
            const reports                                 = [], envLen0 = fixture.envLog.length, {publication} = makeCountedPublication(fixture, {readLineage: unavailable, founding: FOUNDING});
            const res                                     = await fixture.runEffects({record: recordC, recordPath: runCPath, host, evaluation: await evaluate(recordC), evaluate, report: msg => reports.push(msg), publication});
            expect(reports.join('\n')).not.toContain('founding-input-required');
            expect(findReceipt(res, EFFECT_IDS.writeEnv)?.outcome).toBe(RECEIPT_OUTCOMES.accepted);
            expect(fixture.envLog.slice(envLen0).map(entry => entry.parsedEnv.NEO_IDENTITY_PUBLICATION_FOUNDING)).not.toContain(EMPTY_FOUNDING_TEXT);
        }, {attemptId: 'attempt-stopped', kid: 'gen-stopped'});
    });

    test('real two-OS-process concurrent recovery over a pre-seeded stale dead-PID fileLease and shared reservation converges once', async () => {
        await withTempDir('two-proc-', async procRoot => {
            const
                RUN_PROC_A       = '3c4d5e6f-7a8b-4901-bcde-f01234567890', RUN_PROC_B = '4d5e6f7a-8b9c-4012-8def-012345678901',
                setupRoot        = path.join(procRoot, 'setup'), secretsDir = path.join(procRoot, 'secrets'),
                custodyPath      = path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME), dbPath = path.join(procRoot, 'mc.sqlite'),
                bootPath         = path.join(procRoot, 'boot.txt'), eventsPath = path.join(procRoot, 'events.ndjson'),
                goPath           = path.join(procRoot, 'go.flag'), workerPath = path.join(procRoot, 'worker.mjs'),
                originRecordPath = setupRecordPath(setupRoot, RUN_A), runProcAPath = setupRecordPath(setupRoot, RUN_PROC_A), runProcBPath = setupRecordPath(setupRoot, RUN_PROC_B),
                attemptId        = 'attempt-two-proc', kid = 'gen-two-proc';

            await fs.mkdir(setupRoot, {recursive: true, mode: 0o700});
            await fs.mkdir(secretsDir, {recursive: true, mode: 0o700});
            const db = openMcDatabase(dbPath), reserveBoot = buildBootDescriptor({attemptId, issuer: DEFAULT_PUBLICATION_ISSUER, kid, originRunId: RUN_A, target: mcTarget}), reserved = consumeIdentityPublicationBoot(db, reserveBoot, mcTarget);
            db.close();
            await fs.writeFile(bootPath, reserveBoot, 'utf8');

            const host = createHost({fsModule: fs, platform: () => 'darwin', uid: () => process.getuid(), now: () => NOW});
            await persistSetupRecord(originRecordPath, withClass9(createSetupRecord({runId: RUN_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), makeClass9Section({attemptId, kid, reservedHead: reserved.head})), host);
            await persistSetupRecord(runProcAPath, createSetupRecord({runId: RUN_PROC_A, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), host);
            await persistSetupRecord(runProcBPath, createSetupRecord({runId: RUN_PROC_B, target, recipeVersion: RECIPE_VERSION, now: () => NOW}), host);
            await writeStaleLease(setupRoot);

            const cfg = {setupRoot, secretsDir, dbPath, bootPath, eventsPath, goPath, originRecordPath, target, mcTarget, custodyPath};
            await fs.writeFile(workerPath, `
import Database from ${JSON.stringify(path.join(brainRoot, 'node_modules/better-sqlite3/lib/index.js'))};
import {createHash, generateKeyPairSync} from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const load = rel => import(pathToFileURL(path.join(${JSON.stringify(brainRoot)}, rel)).href);
const [{provisionFamilyPublicationTrust}, {createHost}, {readSetupRecord}, {consumeIdentityPublicationBoot, readIdentityPublicationLineage}] = await Promise.all([
    load('ai/services/fleet/familyPublicationProvisioning.mjs'), load('ai/services/fleet/hostEffects.mjs'),
    load('ai/services/fleet/setupRunRecord.mjs'), load('ai/services/memory-core/helpers/identityPublicationLineage.mjs')
]);
const [runId, recordPath, readyPath] = process.argv.slice(2), cfg = ${JSON.stringify(cfg)};
const logEvent = payload => fsSync.appendFileSync(cfg.eventsPath, JSON.stringify({pid: process.pid, runId, ...payload}) + '\\n', 'utf8');
const db = new Database(cfg.dbPath); db.pragma('busy_timeout = 5000');
const host = createHost({
    fsModule: {...fs, rename: async (src, dst) => {
        if (path.resolve(dst) === path.resolve(cfg.originRecordPath) && JSON.parse(await fs.readFile(src, 'utf8'))?.class9?.current?.generate?.outcome === 'dispatched') logEvent({event: 'dispatch'});
        return fs.rename(src, dst);
    }},
    platform: () => 'darwin', uid: () => process.getuid(), now: () => Date.now()
});
const loaded = await readSetupRecord(recordPath, {fsModule: fs});
fsSync.writeFileSync(readyPath, String(process.pid), 'utf8');
while (!fsSync.existsSync(cfg.goPath)) await new Promise(resolve => setTimeout(resolve, 10));
const result = await provisionFamilyPublicationTrust({
    setupRoot: cfg.setupRoot, record: loaded.record, recordPath, target: cfg.target, secretsDir: cfg.secretsDir, host,
    readLineage: () => readIdentityPublicationLineage(db, fsSync.existsSync(cfg.bootPath) ? fsSync.readFileSync(cfg.bootPath, 'utf8') : null, cfg.mcTarget),
    applyVerifierBoot: async ({bootJson}) => {
        consumeIdentityPublicationBoot(db, bootJson, cfg.mcTarget);
        const tmpBoot = cfg.bootPath + '.tmp-' + process.pid;
        fsSync.writeFileSync(tmpBoot, bootJson, 'utf8'); fsSync.renameSync(tmpBoot, cfg.bootPath);
        logEvent({event: 'applyVerifierBoot', custodySha256: fsSync.existsSync(cfg.custodyPath) ? createHash('sha256').update(fsSync.readFileSync(cfg.custodyPath)).digest('hex') : null});
        return {};
    },
    generateKeyPair: async () => { logEvent({event: 'generateKeyPair'}); await new Promise(resolve => setTimeout(resolve, 60)); return generateKeyPairSync('ed25519').privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url'); }
});
db.close();
process.stdout.write(JSON.stringify({pid: process.pid, runId, result}) + '\\n');
`, 'utf8');

            const readyA   = path.join(procRoot, 'ready-a.flag'), readyB = path.join(procRoot, 'ready-b.flag');
            const runChild = (runId, recordPath, readyPath) => new Promise((resolve, reject) => {
                const child  = spawn(process.execPath, [workerPath, runId, recordPath, readyPath], {cwd: brainRoot, stdio: ['ignore', 'pipe', 'pipe']});
                let   stdout = '', stderr = '';
                child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
                child.on('error', reject); child.on('close', code => resolve({code, stdout, stderr}));
            });
            const [procAPromise, procBPromise] = [runChild(RUN_PROC_A, runProcAPath, readyA), runChild(RUN_PROC_B, runProcBPath, readyB)];
            while (!fsSync.existsSync(readyA) || !fsSync.existsSync(readyB)) await new Promise(resolve => setTimeout(resolve, 10));
            await fs.writeFile(goPath, 'go\n', 'utf8');

            const [procAOut, procBOut] = await Promise.all([procAPromise, procBPromise]);
            expect(procAOut.code).toBe(0); expect(procBOut.code).toBe(0);
            const parsedA = JSON.parse(procAOut.stdout.trim()), parsedB = JSON.parse(procBOut.stdout.trim());
            expect(parsedA.pid).not.toBe(parsedB.pid);
            expect(parsedA.result).toMatchObject({state: 'bound', attemptId, kid, originRunId: RUN_A});
            expect(parsedB.result).toMatchObject({state: 'bound', attemptId, kid, originRunId: RUN_A, fingerprint: parsedA.result.fingerprint, head: parsedA.result.head});

            const events = (await fs.readFile(eventsPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l)), bootEvents = events.filter(e => e.event === 'applyVerifierBoot');
            expect(events.filter(e => e.event === 'generateKeyPair')).toHaveLength(1);
            expect(events.filter(e => e.event === 'dispatch')).toHaveLength(1);
            expect(bootEvents).toHaveLength(1);
            expect(bootEvents[0].custodySha256).toBe(createHash('sha256').update(await fs.readFile(custodyPath)).digest('hex'));
        });
    });

    test('saveAttempt preserves existing class9.failure across retries until boundResult clears failure', async () => {
        await withFixture(async fixture => {
            const
                priorFailure  = {state: 'conflict', code: 'lineage-conflict', reason: 'prior failure', failedAt: '2026-12-04T06:00:00.000Z'},
                failedRecord  = withClass9Failure(fixture.record, priorFailure),
                diskSnapshots = [];

            await persistSetupRecord(fixture.recordPath, failedRecord, fixture.host);

            const instrumentedHost = createHost({
                fsModule: {
                    ...fixture.host.fsModule,
                    rename: async (src, dst) => {
                        await fixture.host.fsModule.rename(src, dst);
                        if (path.resolve(dst) === path.resolve(fixture.recordPath)) {
                            diskSnapshots.push(JSON.parse(await fs.readFile(fixture.recordPath, 'utf8')));
                        }
                    }
                },
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                now     : fixture.host.now,
                run     : fixture.host.run
            });

            const res = await fixture.runProvision({
                record: failedRecord,
                host  : instrumentedHost
            });

            expect(res.state).toBe('bound');
            expect(res.record.class9.failure).toBeUndefined();

            const inFlightSnapshots = diskSnapshots.filter(snap => snap.class9?.current && snap.class9.current.consume?.outcome !== 'consumed');
            expect(inFlightSnapshots.length).toBeGreaterThan(0);
            for (const snap of inFlightSnapshots) {
                expect(snap.class9.failure).toEqual(priorFailure);
            }

            const finalDisk = JSON.parse(await fs.readFile(fixture.recordPath, 'utf8'));
            expect(finalDisk.class9.current.consume.outcome).toBe('consumed');
            expect(finalDisk.class9.failure).toBeUndefined();
        });
    });

    test('provisionPublicationInSetup initializes Fleet publication journal inside fleet-server volume before phase-2 bind, preserves existing Fleet data, verifies read-only on already-bound reruns, and refuses missing/corrupt/foreign custody without recreating files', async () => {
        await withFixture(async fixture => {
            const
                cliLayout     = hostLayout({homeDir: fixture.layout.homeDir, stateRoot: fixture.stateRoot}),
                sentinelPath  = path.join(fixture.fleetVolumeDir, 'existing-fleet-sentinel.json'),
                sentinelBytes = '{"existing":"preserved"}\n',
                journalDir    = fixture.journalDir,
                journalPath   = path.join(journalDir, 'publication-intents.json');

            await fs.writeFile(sentinelPath, sentinelBytes, {mode: 0o600});

            let   journalPresentAtBind = false;
            const observingHost        = createHost({
                fsModule: fixture.host.fsModule,
                now     : fixture.host.now,
                platform: fixture.host.platform,
                run     : async (command, args) => {
                    if (command === 'docker' && args[0] === 'compose' && args.includes('up')) {
                        const envIdx  = args.indexOf('--env-file');
                        const envText = await fs.readFile(envIdx >= 0 ? args[envIdx + 1] : cliLayout.envFile, 'utf8');
                        if (envText.includes('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE=')) {
                            journalPresentAtBind = fsSync.existsSync(journalPath);
                        }
                    }
                    return fixture.host.run(command, args);
                },
                uid: fixture.host.uid
            });

            // Provision through real setup orchestration with NO explicit journalDirectory override
            const bound = await provisionPublicationInSetup({
                founding     : FOUNDING,
                host         : observingHost,
                layout       : cliLayout,
                mintAttemptId: () => 'attempt-journal-custody-1',
                mintKid      : () => 'gen-journal-custody-1',
                readLineage  : fixture.readLineage,
                readSnapshot : fixture.readSnapshot,
                record       : fixture.record,
                recordPath   : fixture.recordPath,
                setupRoot    : fixture.setupRoot,
                target
            });

            expect(bound.state).toBe('bound');
            expect(journalPresentAtBind).toBe(true);
            expect(fsSync.existsSync(path.join(fixture.stateRoot, 'fleet'))).toBe(false);
            expect(await fs.readFile(sentinelPath, 'utf8')).toBe(sentinelBytes);
            expect(fixture.journalLog).toHaveLength(1);
            expect(fixture.journalLog[0].args.slice(fixture.journalLog[0].args.indexOf('exec'))).toEqual([
                'exec', '-T', 'fleet-server', 'node', PUBLICATION_JOURNAL_CLI,
                'init', '--plane-id', mcTarget.planeId, '--data-root', mcTarget.dataRoot, '--issuer', DEFAULT_PUBLICATION_ISSUER
            ]);
            expect((await fs.lstat(journalDir)).mode & 0o777).toBe(0o700);
            expect((await fs.lstat(journalPath)).mode & 0o777).toBe(0o600);
            expect(JSON.parse(await fs.readFile(journalPath, 'utf8'))).toEqual({
                entries: [],
                issuer : DEFAULT_PUBLICATION_ISSUER,
                target : mcTarget,
                version: 1
            });

            // Idempotent re-run on already-bound plane verifies existing journal read-only inside fleet-server
            const rerun = await provisionPublicationInSetup({
                host        : fixture.host,
                layout      : cliLayout,
                readLineage : fixture.readLineage,
                readSnapshot: fixture.readSnapshot,
                record      : bound.record,
                recordPath  : fixture.recordPath,
                setupRoot   : fixture.setupRoot,
                target
            });
            expect(rerun.state).toBe('bound');
            expect(fixture.journalLog).toHaveLength(2);
            expect(fixture.journalLog[1].cliArgs[0]).toBe('verify');

            // Missing journal file on an already-bound plane MUST refuse journal-missing without recreating it
            const savedBytes = await fs.readFile(journalPath, 'utf8');
            await fs.unlink(journalPath);
            const missingFileRefused = await provisionPublicationInSetup({
                host        : fixture.host,
                layout      : cliLayout,
                readLineage : fixture.readLineage,
                readSnapshot: fixture.readSnapshot,
                record      : bound.record,
                recordPath  : fixture.recordPath,
                setupRoot   : fixture.setupRoot,
                target
            });
            expect(missingFileRefused.state).toBe('refused');
            expect(missingFileRefused.code).toBe('journal-missing');
            expect(fsSync.existsSync(journalPath)).toBe(false);

            // Missing journal directory on an already-bound plane MUST refuse journal-missing without recreating directory or file
            await fs.rm(journalDir, {force: true, recursive: true});
            const missingDirRefused = await provisionPublicationInSetup({
                host        : fixture.host,
                layout      : cliLayout,
                readLineage : fixture.readLineage,
                readSnapshot: fixture.readSnapshot,
                record      : bound.record,
                recordPath  : fixture.recordPath,
                setupRoot   : fixture.setupRoot,
                target
            });
            expect(missingDirRefused.state).toBe('refused');
            expect(missingDirRefused.code).toBe('journal-missing');
            expect(fsSync.existsSync(journalDir)).toBe(false);
            expect(fsSync.existsSync(journalPath)).toBe(false);

            // Restore directory & test corrupt existing journal custody fails closed without mutating the file
            await fs.mkdir(journalDir, {mode: 0o700, recursive: true});
            await fs.chmod(journalDir, 0o700);
            const corruptBytes = '{corrupt-journal\n';
            await fs.writeFile(journalPath, corruptBytes, {mode: 0o600});
            const refused = await provisionPublicationInSetup({
                host        : fixture.host,
                layout      : cliLayout,
                readLineage : fixture.readLineage,
                readSnapshot: fixture.readSnapshot,
                record      : bound.record,
                recordPath  : fixture.recordPath,
                setupRoot   : fixture.setupRoot,
                target
            });
            expect(refused.state).toBe('refused');
            expect(refused.code).toBe('journal-unreadable');
            expect(await fs.readFile(journalPath, 'utf8')).toBe(corruptBytes);

            // Foreign-target canonical journal also fails closed without mutating the file
            const foreignBytes = stringifyCanonicalJson({
                entries: [],
                issuer : DEFAULT_PUBLICATION_ISSUER,
                target : {dataRoot: mcTarget.dataRoot, planeId: 'other-plane'},
                version: 1
            }) + '\n';
            await fs.writeFile(journalPath, foreignBytes, {mode: 0o600});
            const foreignRefused = await provisionPublicationInSetup({
                host        : fixture.host,
                layout      : cliLayout,
                readLineage : fixture.readLineage,
                readSnapshot: fixture.readSnapshot,
                record      : bound.record,
                recordPath  : fixture.recordPath,
                setupRoot   : fixture.setupRoot,
                target
            });
            expect(foreignRefused.state).toBe('refused');
            expect(foreignRefused.code).toBe('journal-invalid');
            expect(await fs.readFile(journalPath, 'utf8')).toBe(foreignBytes);

            // Restoring original valid journal allows already-bound rerun to verify cleanly again
            await fs.writeFile(journalPath, savedBytes, {mode: 0o600});
            const restored = await provisionPublicationInSetup({
                host        : fixture.host,
                layout      : cliLayout,
                readLineage : fixture.readLineage,
                readSnapshot: fixture.readSnapshot,
                record      : bound.record,
                recordPath  : fixture.recordPath,
                setupRoot   : fixture.setupRoot,
                target
            });
            expect(restored.state).toBe('bound');
            expect(await fs.readFile(sentinelPath, 'utf8')).toBe(sentinelBytes);
        });
    });

    test('provisionPublicationInSetup runs inventory prerequisite via --configured-graph, seeds singleton pairs, verifies fresh coverage, handles no-write retry, lost reply, mixed partial, blocked, refused, and empty seeds (#2246)', async () => {
        await withFixture(async fixture => {
            const bound = await fixture.runProvision({
                mintAttemptId: () => 'attempt-seed-1',
                mintKid      : () => 'gen-seed-1'
            });
            expect(bound.state).toBe('bound');
            // Inventory prerequisite -> seed --apply -> post-seed fresh inventory proof (pre-baseline membership-unknown)
            expect(fixture.subjectBindLog.map(call => call.cliArgs[0])).toEqual(['inventory', 'seed', 'inventory']);
            expect(fixture.subjectBindLog[0].args.slice(fixture.subjectBindLog[0].args.indexOf('exec'))).toEqual([
                'exec', '-T', 'mc-server', 'node', SUBJECT_BINDINGS_CLI,
                'inventory', '--configured-graph', '--plane-id', mcTarget.planeId, '--data-root', mcTarget.dataRoot
            ]);
            expect(fixture.subjectBindLog[1].args.slice(fixture.subjectBindLog[1].args.indexOf('exec'))).toEqual([
                'exec', '-T', 'mc-server', 'node', SUBJECT_BINDINGS_CLI,
                'seed', '--configured-graph', '--plane-id', mcTarget.planeId, '--data-root', mcTarget.dataRoot, '--apply'
            ]);
            expect(bound.subjectBindings).toMatchObject({
                mode   : 'seed',
                applied: true,
                counts : {bound: 1, matching: 0, held: 0, refused: 0, unresolved: 0, verifiedBindings: 1}
            });
            expect(readSubjectBindingRecords(fixture.db)).toHaveLength(1);
            expect(readSubjectBindingActivation(fixture.db)).toBeNull();

            // Already-bound pre-baseline no-write retry: runs preflight inventory + fresh verification inventory, zero seed writes
            const beforeRerunCount = fixture.subjectBindLog.length;
            const rerun = await fixture.runProvision({founding: null, record: bound.record});
            expect(rerun.state).toBe('bound');
            expect(fixture.subjectBindLog.slice(beforeRerunCount).map(call => call.cliArgs[0])).toEqual(['inventory', 'inventory']);
            expect(rerun.subjectBindings).toMatchObject({
                mode   : 'verified-no-write',
                applied: false,
                counts : {bound: 0, matching: 1, held: 0, refused: 0, unresolved: 0, verifiedBindings: 1}
            });
            expect(readSubjectBindingActivation(fixture.db)).toBeNull();

            // Matching available snapshot verifies directly without a second inventory call and zero seed writes
            const founderSubject        = {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900001'};
            const beforeAvailableCount  = fixture.subjectBindLog.length;
            const availableVerified     = await fixture.runProvision({
                founding    : null,
                record      : bound.record,
                readSnapshot: async () => ({
                    state                 : 'available',
                    publicationObservation: {founding: {digest: JSON.parse(FOUNDING).seed.digest}},
                    snapshot              : {foundingProvenance: {sourceRevision: 'reviewed-rev-1'}},
                    subjectBindings       : [{identityId: '@founder', subject: founderSubject}]
                })
            });
            expect(availableVerified.state).toBe('bound');
            expect(fixture.subjectBindLog.slice(beforeAvailableCount).map(call => call.cliArgs[0])).toEqual(['inventory']);
            expect(availableVerified.subjectBindings).toMatchObject({
                mode   : 'verified-no-write',
                applied: false,
                counts : {matching: 1, verifiedBindings: 1}
            });

            // Transport failure on post-preflight verification readSnapshot() MUST fail closed as unavailable (never fall through to inventory)
            const beforeTransportDrop = fixture.subjectBindLog.length;
            let   snapCalls           = 0;
            const transportFailed     = await fixture.runProvision({
                founding    : null,
                record      : bound.record,
                readSnapshot: async () => {
                    if (++snapCalls >= 3) throw Object.assign(new Error('snapshot transport dropped'), {code: 'publication-snapshot-unavailable'});
                    return fixture.readSnapshot();
                }
            });
            expect(transportFailed).toMatchObject({state: 'unavailable', code: 'publication-snapshot-unavailable'});
            expect(fixture.subjectBindLog.slice(beforeTransportDrop).map(call => call.cliArgs[0])).toEqual(['inventory']);

            // Fresh post-seed available snapshot missing an expected binding MUST fail closed
            const incompleteVerify = await fixture.runProvision({
                founding    : null,
                record      : bound.record,
                readSnapshot: async () => ({
                    state                 : 'available',
                    publicationObservation: {founding: {digest: JSON.parse(FOUNDING).seed.digest}},
                    snapshot              : {foundingProvenance: {sourceRevision: 'reviewed-rev-1'}},
                    subjectBindings       : []
                })
            });
            expect(incompleteVerify).toMatchObject({
                state          : 'refused',
                code           : 'subject-binding-verification-incomplete',
                subjectBindings: {missingBindings: ['@founder']}
            });

            // Pre-baseline no-write retry detects a binding move occurring between preflight inventory and fresh verification inventory
            const fixtureDbPath = path.join(fixture.root, 'sqlite', 'memory-core-graph.sqlite');
            const bindRealRow   = async ({identity, providerBaseUrl, providerUserId, at = NOW + 90_000}) => {
                const envParsed = parseEnvLines(await fs.readFile(fixture.envPath, 'utf8'));
                await runSubjectBindingsCli([
                    'node', 'subjectBindings.mjs', 'bind',
                    '--db-path', fixtureDbPath,
                    '--identity', identity,
                    '--auth-provider', 'github',
                    '--provider-base-url', providerBaseUrl,
                    '--provider-user-id', providerUserId,
                    '--apply'
                ], {
                    aiConfig: {
                        identityPublicationBoot: envParsed.NEO_IDENTITY_PUBLICATION_BOOT,
                        plane                  : {id: mcTarget.planeId, dataRoot: mcTarget.dataRoot},
                        storagePaths           : {graph: fixtureDbPath}
                    },
                    now: () => at
                });
            };
            let invReadCount = 0;
            const movedBetweenHost = createHost({
                fsModule: fixture.host.fsModule,
                now     : fixture.host.now,
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                run     : async (command, args) => {
                    const out = await fixture.host.run(command, args);
                    if (args.includes(SUBJECT_BINDINGS_CLI) && args.includes('inventory') && ++invReadCount === 1) {
                        await bindRealRow({identity: '@founder', providerBaseUrl: 'https://github.moved.example/api/v3', providerUserId: '900001'});
                    }
                    return out;
                }
            });
            const movedBetween = await fixture.runProvision({founding: null, host: movedBetweenHost, record: bound.record});
            expect(movedBetween).toMatchObject({
                state          : 'refused',
                code           : 'subject-binding-verification-incomplete',
                subjectBindings: {mode: 'verified-no-write', applied: false, missingBindings: ['@founder']}
            });
            expect(invReadCount).toBe(2);

            const unavailable = await fixture.runProvision({
                founding           : null,
                record             : bound.record,
                seedSubjectBindings: async () => { throw Object.assign(new Error('mc-server exec failed'), {code: 'subject-binding-seed-unavailable'}); }
            });
            expect(unavailable).toMatchObject({state: 'unavailable', code: 'subject-binding-seed-unavailable'});
        });

        // Real SQLite existing conflict on @founder + free singleton @second refuses BEFORE seed with zero writes
        await withFixture(async fixture => {
            const fixtureDbPath = path.join(fixture.root, 'sqlite', 'memory-core-graph.sqlite');
            fixture.db.prepare('INSERT INTO Nodes (id, user_id, data) VALUES (?, NULL, ?)')
                .run('@second', JSON.stringify({id: '@second', label: 'AgentIdentity', properties: {accountType: 'agent'}}));

            let preboundConflict = false;
            const conflictHost = createHost({
                fsModule: fixture.host.fsModule,
                now     : fixture.host.now,
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                run     : async (command, args) => {
                    if (args.includes(SUBJECT_BINDINGS_CLI) && args.includes('inventory') && !preboundConflict) {
                        preboundConflict = true;
                        const envParsed = parseEnvLines(await fs.readFile(fixture.envPath, 'utf8'));
                        await runSubjectBindingsCli([
                            'node', 'subjectBindings.mjs', 'bind',
                            '--db-path', fixtureDbPath,
                            '--identity', '@founder',
                            '--auth-provider', 'github',
                            '--provider-base-url', 'https://api.github.com',
                            '--provider-user-id', '999999',
                            '--apply'
                        ], {
                            aiConfig: {
                                identityPublicationBoot: envParsed.NEO_IDENTITY_PUBLICATION_BOOT,
                                plane                  : {id: mcTarget.planeId, dataRoot: mcTarget.dataRoot},
                                storagePaths           : {graph: fixtureDbPath}
                            },
                            now: () => NOW
                        });
                    }
                    return fixture.host.run(command, args);
                }
            });

            const conflictPlusFreeFounding = stringifyCanonicalJson({
                sourceRevision: 'reviewed-conflict-plus-free-1',
                seed          : compileFoundingFamilySeed({
                    identities: [
                        {id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'claude'}},
                        {id: '@second',  type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}
                    ],
                    subjects: [
                        {identityKey: '@founder', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900001'}},
                        {identityKey: '@second',  subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900002'}}
                    ]
                })
            });

            const refused = await fixture.runProvision({
                founding     : conflictPlusFreeFounding,
                host         : conflictHost,
                mintAttemptId: () => 'attempt-conflict-1',
                mintKid      : () => 'gen-conflict-1'
            });
            expect(refused).toMatchObject({
                state          : 'refused',
                code           : 'subject-binding-seed-refused',
                subjectBindings: {
                    mode   : 'inventory',
                    applied: false,
                    counts : {refused: 1},
                    refused: [{identityId: '@founder', code: 'SUBJECT_BINDING_IDENTITY_CLAIMED'}]
                }
            });
            expect(fixture.subjectBindLog.map(call => call.cliArgs[0])).toEqual(['inventory']);
            expect(readSubjectBindingRecords(fixture.db).map(({data}) => data.identityId)).toEqual(['@founder']);
        });

        // Real SQLite administrative endpoint move on @founder surfaces blocked (held) with zero seed writes
        await withFixture(async fixture => {
            const fixtureDbPath = path.join(fixture.root, 'sqlite', 'memory-core-graph.sqlite');
            let preboundMoved = false;
            const heldHost = createHost({
                fsModule: fixture.host.fsModule,
                now     : fixture.host.now,
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                run     : async (command, args) => {
                    if (args.includes(SUBJECT_BINDINGS_CLI) && args.includes('inventory') && !preboundMoved) {
                        preboundMoved = true;
                        const envParsed = parseEnvLines(await fs.readFile(fixture.envPath, 'utf8'));
                        await runSubjectBindingsCli([
                            'node', 'subjectBindings.mjs', 'bind',
                            '--db-path', fixtureDbPath,
                            '--identity', '@founder',
                            '--auth-provider', 'github',
                            '--provider-base-url', 'https://github.example.com/api/v3',
                            '--provider-user-id', '900001',
                            '--apply'
                        ], {
                            aiConfig: {
                                identityPublicationBoot: envParsed.NEO_IDENTITY_PUBLICATION_BOOT,
                                plane                  : {id: mcTarget.planeId, dataRoot: mcTarget.dataRoot},
                                storagePaths           : {graph: fixtureDbPath}
                            },
                            now: () => NOW
                        });
                    }
                    return fixture.host.run(command, args);
                }
            });

            const held = await fixture.runProvision({
                host         : heldHost,
                mintAttemptId: () => 'attempt-held-1',
                mintKid      : () => 'gen-held-1'
            });
            expect(held).toMatchObject({
                state          : 'blocked',
                code           : 'subject-binding-seed-blocked',
                subjectBindings: {
                    mode   : 'inventory',
                    applied: false,
                    counts : {held: 1},
                    held   : ['@founder']
                }
            });
            expect(fixture.subjectBindLog.map(call => call.cliArgs[0])).toEqual(['inventory']);
            expect(readSubjectBindingRecords(fixture.db)).toHaveLength(1);
            expect(readSubjectBindingRecords(fixture.db)[0].data.providerBaseUrl).toBe('https://github.example.com/api/v3');
        });

        // Lost reply after seed commits: first attempt returns unavailable; retry sees bound rows in inventory (no write) and completes
        await withFixture(async fixture => {
            let lostOnce = false;
            const lostReplyHost = createHost({
                fsModule: fixture.host.fsModule,
                now     : fixture.host.now,
                platform: fixture.host.platform,
                uid     : fixture.host.uid,
                run     : async (command, args) => {
                    const out = await fixture.host.run(command, args);
                    if (args.includes(SUBJECT_BINDINGS_CLI) && args.includes('seed') && !lostOnce) {
                        lostOnce = true;
                        throw new Error('connection reset after commit');
                    }
                    return out;
                }
            });

            const firstAttempt = await fixture.runProvision({
                host         : lostReplyHost,
                mintAttemptId: () => 'attempt-lost-1',
                mintKid      : () => 'gen-lost-1'
            });
            expect(firstAttempt).toMatchObject({state: 'unavailable', code: 'subject-binding-seed-unavailable'});
            expect(readSubjectBindingRecords(fixture.db)).toHaveLength(1);

            const beforeRetry = fixture.subjectBindLog.length;
            const retry       = await fixture.runProvision({founding: null, record: firstAttempt.record});
            expect(retry.state).toBe('bound');
            expect(fixture.subjectBindLog.slice(beforeRetry).map(call => call.cliArgs[0])).toEqual(['inventory', 'inventory']);
            expect(retry.subjectBindings).toMatchObject({mode: 'verified-no-write', applied: false, counts: {matching: 1, verifiedBindings: 1}});
        });

        // Mixed outcome (one seedable + one identity-unknown) returns partial (never bound) and persists class9.failure through performEffects
        await withFixture(async fixture => {
            const mixedFounding = stringifyCanonicalJson({
                sourceRevision: 'reviewed-mixed-1',
                seed          : compileFoundingFamilySeed({
                    identities: [
                        {id: '@founder', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'claude'}},
                        {id: '@missing', type: 'AgentIdentity', properties: {accountType: 'agent', modelFamily: 'gpt'}}
                    ],
                    subjects: [
                        {identityKey: '@founder', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900001'}},
                        {identityKey: '@missing', subject: {authProvider: 'github', providerBaseUrl: 'https://api.github.com', providerUserId: '900002'}}
                    ]
                })
            });

            const partial = await fixture.runProvision({
                founding     : mixedFounding,
                mintAttemptId: () => 'attempt-mixed-1',
                mintKid      : () => 'gen-mixed-1'
            });
            expect(partial).toMatchObject({
                state          : 'partial',
                code           : 'subject-binding-seed-incomplete',
                subjectBindings: {mode: 'seed', applied: true, counts: {bound: 1, unresolved: 1}}
            });
            expect(readSubjectBindingRecords(fixture.db)).toHaveLength(1);

            // Rerun with @founder now bound and @missing still absent is blocked (zero seed writes) and persists through performEffects
            const beforeBlocked = fixture.subjectBindLog.length;
            const blocked       = await fixture.runProvision({founding: null, record: partial.record});
            expect(blocked).toMatchObject({
                state          : 'blocked',
                code           : 'subject-binding-seed-blocked',
                subjectBindings: {mode: 'inventory', applied: false, counts: {matching: 1, unresolved: 1}}
            });
            expect(fixture.subjectBindLog.slice(beforeBlocked).map(call => call.cliArgs[0])).toEqual(['inventory']);

            const reports = [];
            const effectsRecord = await fixture.runEffects({
                record     : partial.record,
                report     : msg => reports.push(msg),
                publication: {setupRoot: fixture.setupRoot, readLineage: fixture.readLineage, founding: null}
            });
            expect(reports.some(msg => msg.includes('blocked: subject-binding-seed-blocked'))).toBe(true);
            expect(effectsRecord.class9.failure).toMatchObject({state: 'blocked', code: 'subject-binding-seed-blocked'});
        });

        // Empty founding seed skips subjectBindings seeding cleanly
        await withFixture(async fixture => {
            const boundEmpty = await fixture.runProvision({
                founding     : EMPTY_FOUNDING_TEXT,
                mintAttemptId: () => 'attempt-seed-empty-1',
                mintKid      : () => 'gen-seed-empty-1'
            });
            expect(boundEmpty.state).toBe('bound');
            expect(fixture.subjectBindLog).toHaveLength(0);
            expect(boundEmpty.subjectBindings).toBeUndefined();
        });
    });
});
