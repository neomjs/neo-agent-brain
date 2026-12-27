import {expect, test}  from '@playwright/test';
import {spawnSync}     from 'node:child_process';
import fs              from 'node:fs/promises';
import net             from 'node:net';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    EFFECT_IDS,
    SECRET_FILE_MODE,
    applyEffect,
    createHost,
    effectInputDigest,
    effectInputKey,
    forgeObservation,
    hostEffectHandlers,
    persistSetupRecord,
    probePort,
    recordConsent,
    recordVerification,
    patchEnvFile,
    renderEnvFile,
    settleReceipt
} from '../../../../../../ai/services/fleet/hostEffects.mjs';
import {RECIPE_VERSION, STEP_STATUSES, evaluateRecipe} from '../../../../../../ai/services/fleet/firstRunRecipe.mjs';
import {
    RECEIPT_OUTCOMES,
    RETIRE_REASONS,
    contentDigest,
    createSetupRecord,
    findReceipt,
    readSetupRecord,
    retireCurrentProof,
    setupRecordPath,
    withReceipt,
    withVerification
} from '../../../../../../ai/services/fleet/setupRunRecord.mjs';
import {normalizeAmbientPath, setupToolDirs} from '../../../../../../ai/services/fleet/ambientPath.mjs';
import {createDefaultReaders}                from '../../../../../../ai/services/fleet/probePlacement.mjs';

// Real filesystem under a temp root (modes are the point of AC-4); the command runner and the clock are fakes.

const
    RUN_ID = '0f1e2d3c-4b5a-4968-8777-6655443322aa',
    NOW    = Date.UTC(2026, 9, 1, 20, 0, 0),
    PAT    = 'ghp_FAKEPAT0123456789abcdefghijklmnopqrstuv',
    KEY    = 'AIzaSyFAKEPROVIDERKEY-0123456789abcdefgh',
    target = {planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'};

async function scratch() {
    const
        root       = await fs.mkdtemp(path.join(os.tmpdir(), 'first-run-')),
        setupRoot  = path.join(root, 'setup'),
        recordPath = setupRecordPath(setupRoot, RUN_ID),
        calls      = [],
        host       = createHost({run: async (command, args, options) => { calls.push({command, args, options}); return {stdout: '', stderr: ''} }, now: () => NOW}),
        record     = createSetupRecord({runId: RUN_ID, target, recipeVersion: RECIPE_VERSION, now: () => NOW});

    return {root, setupRoot, recordPath, calls, host, record};
}

const modeOf = async filePath => (await fs.stat(filePath)).mode & 0o777;

const
    brainRoot    = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
    FORGE_CLI    = 'ai/scripts/fleet/forgeConnections.mjs',
    GITHUB       = {NEO_AUTH_MODE: 'github-pat', NEO_AUTH_GITHUB_API_BASE_URL: 'https://api.github.com'},
    forgeContext = {project: 'neo-local-agent-os', cwd: '/srv/brain/deploy/cloud', envFile: '/home/op/.neo-ai/config/local-agent-os.env', composeFiles: ['docker-compose.yml', 'docker-compose.local-agent-os.yml'], profiles: ['cloud', 'fleet']};

/**
 * A plane whose Fleet service is the real forge-connection entrypoint over a temp Fleet root, under the plane's
 * auth leaves: only `docker compose exec` is stood in for, so the store, its refusals and its answers are the
 * real ones. `admin` runs the CLI directly, as the plane's operator would; `cli` lists what the effect ran.
 */
async function forgePlane(env = GITHUB) {
    const
        dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-plane-')),
        calls   = [],
        exec    = args => spawnSync(process.execPath, [FORGE_CLI, ...args], {cwd: brainRoot, encoding: 'utf8', env: {...process.env, NEO_FLEET_DATA_DIR: dataDir, ...env}, timeout: 30_000}),
        host    = createHost({now: () => NOW, run: async (command, args, options) => {
            calls.push({command, args, options});

            const result = exec(args.slice(args.indexOf(FORGE_CLI) + 1));

            if (result.status !== 0) {
                throw Object.assign(new Error(`Command failed: ${command} ${args.join(' ')}\n${result.stderr}`), {stdout: result.stdout, stderr: result.stderr});
            }

            return {stdout: result.stdout, stderr: result.stderr};
        }});

    return {
        dataDir,
        calls,
        host,
        admin    : (...args) => JSON.parse(exec(args).stdout),
        cli      : () => calls.map(call => call.args.slice(call.args.indexOf(FORGE_CLI) + 1)),
        storeText: () => fs.readFile(path.join(dataDir, 'forge-connections.json'), 'utf8')
    };
}

test.describe('hostEffects', () => {
    test('AC-2 (ADR 0041 §3): a pending receipt left by an interrupted run is reconcile-required on resume, the handler never re-runs, and only a fresh matching observation settles it', async () => {
        const
            {recordPath, host, record} = await scratch(),
            input                      = {path: path.join(path.dirname(recordPath), 'plane.env'), entries: {NEO_PLANE_ID: 'plane-a'}},
            spy                        = [],
            effects                    = {[EFFECT_IDS.writeEnv]: {...hostEffectHandlers[EFFECT_IDS.writeEnv], handler: async (...args) => { spy.push(args); return {digest: 'x', references: []} }}},
            // what a crash between the handler and its receipt leaves on disk
            parked  = withReceipt(record, {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.pending, inputDigest: effectInputDigest(input), startedAt: 't0'});

        await persistSetupRecord(recordPath, parked, host);

        const resumed = await applyEffect({effectId: EFFECT_IDS.writeEnv, input, record: parked, recordPath, host, effects});

        expect(spy).toHaveLength(0);
        expect(resumed.applied).toBe(false);
        expect(resumed.receipt.outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);
        expect(resumed.receipt.reason).toMatch(/may have run before its receipt was written/);
        expect((await readSetupRecord(recordPath, {fsModule: fs})).record.receipts[0].outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);

        // applying again changes nothing and still never runs the handler
        const again = await applyEffect({effectId: EFFECT_IDS.writeEnv, input, record: resumed.record, recordPath, host, effects});

        expect(spy).toHaveLength(0);
        expect(again.receipt).toBe(resumed.receipt);

        // the step is not green although the carrier is observable
        const parkedEvaluation = await evaluateRecipe({target, record: resumed.record, observers: {envCarrier: async () => ({present: true, digest: 'x'})}, presets: [], now: () => NOW});

        expect(parkedEvaluation.steps.find(step => step.id === 'write-env').status).toBe(STEP_STATUSES.reconcileRequired);

        // a wrong plane's observation does not settle; a non-ok one does not settle; a fresh matching one does
        const wrongPlane = await settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'ok', matchesTarget: false, reason: 'a different plane is answering'}, record: resumed.record, recordPath, host});

        expect(wrongPlane.settled).toBe(false);
        expect(wrongPlane.reason).toBe('a different plane is answering');
        expect(wrongPlane.receipt.outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);

        const notOk = await settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'failed', matchesTarget: true}, record: resumed.record, recordPath, host});

        expect(notOk.settled).toBe(false);

        const settled = await settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'ok', matchesTarget: true, observedAt: '2026-10-01T20:05:00.000Z', digest: 'x'}, record: resumed.record, recordPath, host});

        expect(settled.settled).toBe(true);
        expect(settled.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, settledBy: 'observation', acceptedAt: '2026-10-01T20:05:00.000Z', digest: 'x'});
        expect(spy).toHaveLength(0);

        const settledEvaluation = await evaluateRecipe({target, record: settled.record, observers: {envCarrier: async () => ({present: true, digest: 'x'})}, presets: [], now: () => NOW});

        expect(settledEvaluation.steps.find(step => step.id === 'write-env').status).toBe(STEP_STATUSES.ok);
        await expect(settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'ok', matchesTarget: true}, record: settled.record, recordPath, host})).rejects.toThrow(/holds no pending or reconcile-required receipt/);
    });

    test('the pending receipt carries the digest of the content the handler is about to write where the effect declares one, and an interrupted receipt keeps it', async () => {
        const
            {recordPath, host, record} = await scratch(),
            input                      = {path: path.join(path.dirname(recordPath), 'plane.env'), entries: {NEO_PLANE_ID: 'plane-a'}},
            seen                       = [],
            // each handler reads the receipt the pending write left on disk
            reading = (effectId, digest) => ({...hostEffectHandlers[effectId], handler: async () => { seen.push(findReceipt((await readSetupRecord(recordPath, {fsModule: fs})).record, effectId)); return {digest, references: []} }}),
            effects = {[EFFECT_IDS.writeEnv]: reading(EFFECT_IDS.writeEnv, 'x'), [EFFECT_IDS.writeSecrets]: reading(EFFECT_IDS.writeSecrets, 'y')};

        await persistSetupRecord(recordPath, record, host);

        const env = await applyEffect({effectId: EFFECT_IDS.writeEnv, input, record, recordPath, host, effects});

        await applyEffect({effectId: EFFECT_IDS.writeSecrets, input: {files: [{path: path.join(path.dirname(recordPath), 'token'), content: 's'}]}, record: env.record, recordPath, host, effects});

        expect(seen[0]).toEqual({
            effectId      : 'write-env',
            outcome       : RECEIPT_OUTCOMES.pending,
            inputDigest   : effectInputDigest(input),
            inputKey      : effectInputDigest(input),
            startedAt     : new Date(NOW).toISOString(),
            expectedDigest: contentDigest(renderEnvFile(input.entries))
        });
        expect(seen[1].inputKey).toBe(effectInputKey(EFFECT_IDS.writeSecrets, {files: [{path: path.join(path.dirname(recordPath), 'token'), content: 'another value'}]}));
        expect(seen[1].inputKey).not.toBe(seen[1].inputDigest);
        expect(env.receipt.inputKey).toBe(seen[0].inputKey);
        expect(seen[1], 'a secret\'s content is never an expectation').not.toHaveProperty('expectedDigest');
        expect(env.receipt, 'the accepted receipt carries the handler\'s own digest').not.toHaveProperty('expectedDigest');

        // an interrupted application keeps its expectation through the resume
        const resumed = await applyEffect({effectId: EFFECT_IDS.writeEnv, input, record: withReceipt(record, seen[0]), recordPath, host, effects});

        expect(resumed.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.reconcileRequired, expectedDigest: seen[0].expectedDigest});

        // an input the carrier cannot render records no expectation; the handler fails on it and the receipt says why
        const bad = await applyEffect({effectId: EFFECT_IDS.writeEnv, input: {path: input.path, entries: {'not an env name': 'x'}}, record, recordPath, host});

        expect(bad.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.failed, reason: expect.stringMatching(/is not an env name/)});
        expect(bad.receipt).not.toHaveProperty('expectedDigest')
    });

    test('settleReceipt owns the pending → reconcile-required transition: a non-matching observation persists it without running any handler, a matching one settles a pending receipt directly', async () => {
        const
            {recordPath, host, record} = await scratch(),
            input                      = {path: path.join(path.dirname(recordPath), 'plane.env'), entries: {NEO_PLANE_ID: 'plane-a'}},
            parked                     = withReceipt(record, {effectId: EFFECT_IDS.writeEnv, outcome: RECEIPT_OUTCOMES.pending, inputDigest: effectInputDigest(input), startedAt: 't0'});

        await persistSetupRecord(recordPath, parked, host);

        const marked = await settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'failed', matchesTarget: false, reason: 'a different plane is answering'}, record: parked, recordPath, host});

        expect(marked.settled).toBe(false);
        expect(marked.reason).toBe('a different plane is answering');
        expect(marked.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.reconcileRequired, inputDigest: effectInputDigest(input), startedAt: 't0'});
        expect(marked.receipt.reason).toMatch(/may have run before its receipt was written/);
        expect((await readSetupRecord(recordPath, {fsModule: fs})).record.receipts[0].outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);

        // marking again changes nothing
        const again = await settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'failed', matchesTarget: false}, record: marked.record, recordPath, host});

        expect(again.receipt).toBe(marked.receipt);

        // a pending receipt whose first observation matches settles in one step
        await persistSetupRecord(recordPath, parked, host);

        const direct = await settleReceipt({effectId: EFFECT_IDS.writeEnv, observation: {status: 'ok', matchesTarget: true, observedAt: '2026-10-02T08:30:00.000Z', digest: 'x'}, record: parked, recordPath, host});

        expect(direct.settled).toBe(true);
        expect(direct.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, settledBy: 'observation', digest: 'x'});
        expect((await readSetupRecord(recordPath, {fsModule: fs})).record.receipts[0].outcome).toBe(RECEIPT_OUTCOMES.accepted);
    });

    test('an accepted effect never re-runs on resume for the same input; a different input or a failed receipt is a new application', async () => {
        const
            {recordPath, host, record} = await scratch(),
            runs                       = [],
            effects                    = {probe: {id: 'probe', describe: () => 'probe', handler: async input => { runs.push(input); if (input.fail) throw new Error('disk full'); return {digest: 'd', references: ['/x']} }}},
            first                      = await applyEffect({effectId: 'probe', input: {n: 1}, record, recordPath, host, effects}),
            resume                     = await applyEffect({effectId: 'probe', input: {n: 1}, record: first.record, recordPath, host, effects}),
            changed                    = await applyEffect({effectId: 'probe', input: {n: 2}, record: resume.record, recordPath, host, effects}),
            failed                     = await applyEffect({effectId: 'probe', input: {n: 3, fail: true}, record: changed.record, recordPath, host, effects}),
            retried                    = await applyEffect({effectId: 'probe', input: {n: 3, fail: true}, record: failed.record, recordPath, host, effects});

        expect(first.applied).toBe(true);
        expect(first.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, digest: 'd', references: ['/x'], acceptedAt: '2026-10-01T20:00:00.000Z'});
        expect(resume.applied).toBe(false);
        expect(resume.receipt).toBe(first.receipt);
        expect(changed.applied).toBe(true);
        expect(failed.applied).toBe(false);
        expect(failed.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.failed, reason: 'disk full'});
        expect(retried.applied).toBe(false);
        expect(runs.map(input => input.n)).toEqual([1, 2, 3, 3]);
        // one current receipt per effect; replaced receipts stay in history (bootstrap-record decision §2.7) without duplicating same-input retries
        expect(retried.record.receipts).toHaveLength(1);
        expect(retried.record.history.map(entry => [entry.effectId, entry.reason, entry.receipt.outcome])).toEqual([
            ['probe', RETIRE_REASONS.inputChanged, RECEIPT_OUTCOMES.accepted],
            ['probe', RETIRE_REASONS.inputChanged, RECEIPT_OUTCOMES.accepted]
        ]);
        expect(retried.record.history[0].receipt).toEqual(first.receipt);
        expect(retried.record.history[1].receipt).toEqual(changed.receipt);
        expect((await readSetupRecord(recordPath, {fsModule: fs})).record.receipts[0].outcome).toBe(RECEIPT_OUTCOMES.failed);
        await expect(applyEffect({effectId: 'nope', input: {}, record, recordPath, host, effects})).rejects.toThrow(/unknown effect 'nope'/);
    });

    test('an effect without a handler is an operator action: the instruction is recorded, the host is untouched', async () => {
        const
            {recordPath, host, record} = await scratch(),
            effects                    = {'remote-up': {id: 'remote-up', describe: input => `run docker compose up on ${input.host}`, handler: null}},
            result                     = await applyEffect({effectId: 'remote-up', input: {host: 'edge-1'}, record, recordPath, host, effects});

        expect(result.applied).toBe(false);
        expect(result.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.operatorAction, instruction: 'run docker compose up on edge-1'});
        expect(findReceipt(result.record, 'remote-up').outcome).toBe(RECEIPT_OUTCOMES.operatorAction);
    });

    test('AC-4: the record holds neither the PAT nor the provider key; the env carrier, the secret files and the record are owner-only', async () => {
        const
            {root, recordPath, host, record} = await scratch(),
            envPath                          = path.join(root, 'config', 'local-agent-os.env'),
            patPath                          = path.join(root, 'secrets', 'plane-pat'),
            keyPath                          = path.join(root, 'secrets', 'provider-key'),
            consented                        = await recordConsent({stepId: 'plane-credential', answer: patPath, record, recordPath, host}),
            env                              = await applyEffect({effectId: EFFECT_IDS.writeEnv, input: {path: envPath, entries: {GH_TOKEN: PAT, NEO_MODEL_PROVIDER: 'gemini', NEO_PLANE_ID: 'plane-a'}}, record: consented.record, recordPath, host}),
            secrets                          = await applyEffect({effectId: EFFECT_IDS.writeSecrets, input: {files: [{path: patPath, content: PAT}, {path: keyPath, content: KEY}]}, record: env.record, recordPath, host}),
            recordText                       = await fs.readFile(recordPath, 'utf8');

        expect(env.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(secrets.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(recordText).not.toContain(PAT);
        expect(recordText).not.toContain(KEY);
        expect(recordText).toContain(patPath);
        expect(JSON.parse(recordText).receipts.map(receipt => receipt.references)).toEqual([[envPath], [patPath, keyPath]]);

        expect(await fs.readFile(envPath, 'utf8')).toBe(`GH_TOKEN=${PAT}\nNEO_MODEL_PROVIDER=gemini\nNEO_PLANE_ID=plane-a\n`);
        expect(env.receipt.digest).toBe(contentDigest(`GH_TOKEN=${PAT}\nNEO_MODEL_PROVIDER=gemini\nNEO_PLANE_ID=plane-a\n`));
        expect(await fs.readFile(patPath, 'utf8')).toBe(PAT);

        for (const filePath of [envPath, patPath, keyPath, recordPath]) {
            expect(await modeOf(filePath), filePath).toBe(SECRET_FILE_MODE);
        }
        expect(SECRET_FILE_MODE).toBe(0o600);

        // a consent is a choice or a reference: a pasted token-sized blob is refused by the writer
        await expect(recordConsent({stepId: 'plane-credential', answer: 'x'.repeat(257), record, recordPath, host})).rejects.toThrow(/a choice or a reference/);
        await expect(recordConsent({stepId: 'preset', answer: {id: 'hosted'}, record, recordPath, host})).rejects.toThrow(/a choice or a reference/);
        // an empty secret is refused, not written
        const empty = await applyEffect({effectId: EFFECT_IDS.writeSecrets, input: {files: [{path: path.join(root, 'secrets', 'empty'), content: ''}]}, record: secrets.record, recordPath, host});

        expect(empty.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(empty.receipt.reason).toMatch(/has no content/);
    });

    test('compose-up checks primary-store volume absence before running compose up, and refuses when a primary-store volume exists or cannot be observed', async () => {
        const
            {recordPath, host, record, calls} = await scratch(),
            input                             = {project: 'neo-local-agent-os', cwd: '/srv/brain/deploy/cloud', envFile: '/home/op/.neo-ai/config/local-agent-os.env', composeFiles: ['docker-compose.yml', 'docker-compose.local-agent-os.yml']},
            up                                = await applyEffect({effectId: EFFECT_IDS.composeUp, input, record, recordPath, host});

        expect(calls).toEqual([
            {
                command: 'docker',
                args   : ['volume', 'ls', '--quiet', '--filter', 'label=com.docker.compose.project=neo-local-agent-os', '--filter', 'label=com.docker.compose.volume=shared-sqlite-data'],
                options: {cwd: '/srv/brain/deploy/cloud', encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 5000}
            },
            {
                command: 'docker',
                args   : ['compose', '-p', 'neo-local-agent-os', '--env-file', '/home/op/.neo-ai/config/local-agent-os.env', '-f', 'docker-compose.yml', '-f', 'docker-compose.local-agent-os.yml', 'up', '-d', '--wait'],
                options: {cwd: '/srv/brain/deploy/cloud'}
            }
        ]);
        expect(up.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, references: ['compose:neo-local-agent-os']});
        expect(hostEffectHandlers[EFFECT_IDS.composeUp].describe(input)).toBe('docker compose -p neo-local-agent-os up -d --wait');

        // Existing primary-store volume -> fails closed BEFORE calling `docker compose up`
        const
            existingCalls = [],
            existingHost  = createHost({
                now: () => NOW,
                run: async (command, args) => {
                    existingCalls.push({command, args});
                    if (args[0] === 'volume' && args[1] === 'ls') return {stdout: 'neo-local-agent-os_shared-sqlite-data\n', stderr: ''};
                    if (args[0] === 'volume' && args[1] === 'inspect') {
                        return {stdout: JSON.stringify({'com.docker.compose.project': 'existing-plane', 'com.docker.compose.volume': 'shared-sqlite-data'}), stderr: ''};
                    }
                    throw new Error(`unexpected compose call: ${args.join(' ')}`);
                }
            }),
            existing      = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...input, project: 'existing-plane'}, record: up.record, recordPath, host: existingHost});

        expect(existing.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(existing.receipt.reason).toContain('already has primary-store volume');
        expect(existingCalls.some(call => call.args[0] === 'compose')).toBe(false);

        const
            broken = createHost({run: async () => { throw new Error('docker: command not found') }, now: () => NOW}),
            down   = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...input, project: 'other'}, record: up.record, recordPath, host: broken});

        expect(down.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.failed});
        expect(down.receipt.reason).toContain('primary-store volume absence');

        const partial = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {project: 'p'}, record, recordPath, host});

        expect(partial.receipt.reason).toMatch(/needs project, cwd, envFile and composeFiles/);
    });

    test('compose-up allows retrying a project whose volume this setup run created, while still refusing foreign volumes, rebound targets, and unknown volume state', async () => {
        const
            {recordPath, record} = await scratch(),
            baseInput            = {project: 'neo-first-run', cwd: '/srv/brain/deploy/cloud', envFile: '/home/op/.neo-ai/config/local-agent-os.env', composeFiles: ['docker-compose.yml', 'docker-compose.local-agent-os.yml']},
            volumeHost           = ({volumePresent, failCompose = false, volumeError = null}) => {
                const calls = [];

                return {
                    calls,
                    host: createHost({
                        now: () => NOW,
                        run: async (command, args) => {
                            calls.push({command, args});
                            if (args[0] === 'volume' && args[1] === 'ls') {
                                if (volumeError) throw new Error(volumeError);
                                return {stdout: volumePresent ? `${baseInput.project}_shared-sqlite-data\n` : '', stderr: ''};
                            }
                            if (args[0] === 'volume' && args[1] === 'inspect') {
                                return {stdout: JSON.stringify({'com.docker.compose.project': baseInput.project, 'com.docker.compose.volume': 'shared-sqlite-data'}), stderr: ''};
                            }
                            if (args[0] === 'compose') {
                                if (failCompose) throw new Error('dependency failed to start: container mc-server is unhealthy');
                                return {stdout: '', stderr: ''};
                            }
                            throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
                        }
                    })
                };
            };

        // 1) Try 1 on a fresh host: volume ABSENT -> compose up runs, creates volume, then fails healthcheck
        const
            try1Host = volumeHost({volumePresent: false, failCompose: true}),
            try1     = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v1'}, record, recordPath, host: try1Host.host});

        expect(try1.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(try1.receipt.reason).toContain('mc-server is unhealthy');
        expect(try1.receipt.references).toEqual(['compose:neo-first-run']);
        expect(try1Host.calls.some(call => call.args[0] === 'compose')).toBe(true);

        // 2) Try 2 after operator fixes setting (envDigest changed) while Try 1's volume now exists -> ALLOWED
        const
            try2Host = volumeHost({volumePresent: true, failCompose: false}),
            try2     = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v2'}, record: try1.record, recordPath, host: try2Host.host});

        expect(try2.applied).toBe(true);
        expect(try2.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(try2.receipt.references).toEqual(['compose:neo-first-run']);
        expect(try2Host.calls.some(call => call.args[0] === 'compose')).toBe(true);

        // 3) Re-applying accepted compose-up on envMutated while volume exists -> ALLOWED
        const
            envMutatedHost = volumeHost({volumePresent: true, failCompose: false}),
            envMutated     = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v3'}, record: try2.record, recordPath, host: envMutatedHost.host, reapplyAccepted: true});

        expect(envMutated.applied).toBe(true);
        expect(envMutated.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);

        // 4) Unmeasurable Docker volume state STILL fails closed even on an owned run
        const
            unknownHost = volumeHost({volumePresent: true, volumeError: 'Cannot connect to the Docker daemon'}),
            unknownRes  = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v4'}, record: envMutated.record, recordPath, host: unknownHost.host, reapplyAccepted: true});

        expect(unknownRes.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(unknownRes.receipt.reason).toContain('primary-store volume absence');
        expect(unknownHost.calls.some(call => call.args[0] === 'compose')).toBe(false);

        // 5) After a transient UNKNOWN failure, the prior input-changed history still keeps volume ownership on recovery
        const
            recoveredHost = volumeHost({volumePresent: true, failCompose: false}),
            recovered     = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v4'}, record: unknownRes.record, recordPath, host: recoveredHost.host});

        expect(recovered.applied).toBe(true);
        expect(recovered.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);

        // 6) Foreign pre-existing volume: Try 1 refused WITHOUT ownership references, so Try 2 STILL refuses!
        const
            foreign1Host = volumeHost({volumePresent: true}),
            foreign1     = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v1'}, record, recordPath, host: foreign1Host.host}),
            foreign2Host = volumeHost({volumePresent: true}),
            foreign2     = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v2'}, record: foreign1.record, recordPath, host: foreign2Host.host});

        expect(foreign1.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(foreign1.receipt.references).toBeUndefined();
        expect(foreign1Host.calls.some(call => call.args[0] === 'compose')).toBe(false);
        expect(foreign2.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(foreign2.receipt.reason).toContain('already has primary-store volume');
        expect(foreign2Host.calls.some(call => call.args[0] === 'compose')).toBe(false);

        // 7) Rebinding to a new target (target-changed) retires volume ownership -> refuses existing volume
        const
            rebound     = retireCurrentProof(try2.record, {target: {...target, planeId: 'plane-b'}, recipeVersion: RECIPE_VERSION, reason: RETIRE_REASONS.targetChanged, now: () => NOW}),
            reboundHost = volumeHost({volumePresent: true}),
            reboundRes  = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v5'}, record: rebound, recordPath, host: reboundHost.host});

        expect(reboundRes.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(reboundRes.receipt.reason).toContain('already has primary-store volume');
        expect(reboundHost.calls.some(call => call.args[0] === 'compose')).toBe(false);
    });

    test('compose-up persists ownership onto the pending receipt before invoking docker compose, so an interrupted first start settled via settleReceipt can re-apply after an envDigest change', async () => {
        const
            {recordPath, record} = await scratch(),
            baseInput            = {project: 'neo-interrupted', cwd: '/srv/brain/deploy/cloud', envFile: '/home/op/.neo-ai/config/local-agent-os.env', composeFiles: ['docker-compose.yml', 'docker-compose.local-agent-os.yml']};

        let diskRecordDuringCompose = null;
        let releaseCompose;

        const
            interruptedHost = createHost({
                now: () => NOW,
                run: async (command, args) => {
                    if (args[0] === 'volume' && args[1] === 'ls') {
                        return {stdout: '', stderr: ''};
                    }
                    if (args[0] === 'compose') {
                        diskRecordDuringCompose = (await readSetupRecord(recordPath, {fsModule: fs})).record;
                        await new Promise(resolve => { releaseCompose = resolve });
                        return {stdout: '', stderr: ''};
                    }
                    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
                }
            }),
            inFlight        = applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v1'}, record, recordPath, host: interruptedHost});

        // Wait until docker compose has been entered, then snapshot the record directly from disk as a crashed/restarted app would
        while (!diskRecordDuringCompose) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }

        expect(findReceipt(diskRecordDuringCompose, EFFECT_IDS.composeUp)).toMatchObject({
            outcome   : RECEIPT_OUTCOMES.pending,
            references: ['compose:neo-interrupted']
        });

        // Settle the disk snapshot directly from pending -> accepted (and also verify reconcile-required -> accepted)
        const
            reconcilePath = path.join(path.dirname(recordPath), 'reconcile-record.json'),
            settleHost    = createHost({now: () => NOW}),
            settled       = await settleReceipt({
                effectId   : EFFECT_IDS.composeUp,
                observation: {status: 'ok', matchesTarget: true, digest: 'settled-digest', observedAt: new Date(NOW).toISOString()},
                record     : diskRecordDuringCompose,
                recordPath : reconcilePath,
                host       : settleHost
            });

        expect(settled.settled).toBe(true);
        expect(settled.receipt).toMatchObject({
            outcome   : RECEIPT_OUTCOMES.accepted,
            settledBy : 'observation',
            references: ['compose:neo-interrupted']
        });

        // After settling, a settings change (envDigest) runs compose-up even though Docker now reports the volume present
        const
            nextCalls = [],
            nextHost  = createHost({
                now: () => NOW,
                run: async (command, args) => {
                    nextCalls.push({command, args});
                    if (args[0] === 'volume' && args[1] === 'ls') {
                        return {stdout: `${baseInput.project}_shared-sqlite-data\n`, stderr: ''};
                    }
                    if (args[0] === 'volume' && args[1] === 'inspect') {
                        return {stdout: JSON.stringify({'com.docker.compose.project': baseInput.project, 'com.docker.compose.volume': 'shared-sqlite-data'}), stderr: ''};
                    }
                    if (args[0] === 'compose') {
                        return {stdout: '', stderr: ''};
                    }
                    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
                }
            }),
            reapplied = await applyEffect({
                effectId  : EFFECT_IDS.composeUp,
                input     : {...baseInput, envDigest: 'env-v2'},
                record    : settled.record,
                recordPath: reconcilePath,
                host      : nextHost
            });

        expect(reapplied.applied).toBe(true);
        expect(reapplied.receipt).toMatchObject({
            outcome   : RECEIPT_OUTCOMES.accepted,
            references: ['compose:neo-interrupted']
        });
        expect(nextCalls.some(call => call.args[0] === 'compose')).toBe(true);

        // Also confirm pending -> reconcile-required preserves ownership before settlement
        const
            rrPath    = path.join(path.dirname(recordPath), 'reconcile-required-record.json'),
            rrResult  = await applyEffect({effectId: EFFECT_IDS.composeUp, input: {...baseInput, envDigest: 'env-v1'}, record: diskRecordDuringCompose, recordPath: rrPath, host: settleHost}),
            rrSettled = await settleReceipt({
                effectId   : EFFECT_IDS.composeUp,
                observation: {status: 'ok', matchesTarget: true, digest: 'settled-digest-2', observedAt: new Date(NOW).toISOString()},
                record     : rrResult.record,
                recordPath : rrPath,
                host       : settleHost
            });

        expect(rrResult.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.reconcileRequired, references: ['compose:neo-interrupted']});
        expect(rrSettled.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, references: ['compose:neo-interrupted']});

        releaseCompose();
        await inFlight;
    });

    test('register-forge observes first inside the plane\'s Fleet service: an absent store is initialized and the endpoint registered, a bound one adopted, an initialized one only registered; nothing replays, and no credential reaches a command or the receipt', async () => {
        const
            {recordPath, record} = await scratch(),
            plane                = await forgePlane(),
            input                = {...forgeContext, declared: {authProvider: 'github', endpoint: 'https://api.github.com'}, declaredReason: null},
            first                = await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: plane.host}),
            connectionId         = JSON.parse(await plane.storeText()).bindings['https://api.github.com'];

        // every command is the plane's own CLI in its Fleet service, addressed through the compose context compose-up used
        for (const call of plane.calls) {
            expect(call).toMatchObject({command: 'docker', options: {cwd: forgeContext.cwd}});
            expect(call.args.slice(0, call.args.indexOf(FORGE_CLI) + 1)).toEqual(['compose', '-p', 'neo-local-agent-os', '--env-file', forgeContext.envFile, '-f', 'docker-compose.yml', '-f', 'docker-compose.local-agent-os.yml', '--profile', 'cloud', '--profile', 'fleet', 'exec', '-T', 'fleet-server', 'node', FORGE_CLI]);
        }
        expect(plane.cli()).toEqual([['status'], ['init', '--apply'], ['register', '--provider', 'github', '--endpoint', 'https://api.github.com', '--apply'], ['status']]);
        expect(first.receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, digest: contentDigest(`github https://api.github.com ${connectionId}`), references: [`forge-connection:${connectionId}`]});
        expect(hostEffectHandlers[EFFECT_IDS.registerForge].describe(input)).toBe('register the plane\'s GitHub connection at https://api.github.com');

        // the same input never runs again; a new run over the bound endpoint reads once and adopts it
        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record: first.record, recordPath, host: plane.host})).applied).toBe(false);
        expect(plane.calls).toHaveLength(4);
        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: plane.host})).receipt).toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, references: [`forge-connection:${connectionId}`]});
        expect(plane.cli().slice(4)).toEqual([['status']]);

        // an interrupted registration is never dispatched again: its pending receipt turns reconcile-required, no command runs
        const interrupted = withReceipt(record, {effectId: EFFECT_IDS.registerForge, outcome: RECEIPT_OUTCOMES.pending, inputDigest: effectInputDigest(input), startedAt: 't'});

        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record: interrupted, recordPath, host: plane.host})).receipt.outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);
        expect(plane.calls).toHaveLength(5);

        // an initialized store is never initialized again; an alternate endpoint is the plane's own leaf
        const
            ghe   = await forgePlane({NEO_AUTH_MODE: 'github-pat', NEO_AUTH_GITHUB_API_BASE_URL: 'https://ghe.example.com/api/v3/'}),
            onGhe = {...forgeContext, declared: {authProvider: 'github', endpoint: 'https://ghe.example.com/api/v3'}, declaredReason: null};

        ghe.admin('init', '--apply');

        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input: onGhe, record, recordPath, host: ghe.host})).receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(ghe.cli()).toEqual([['status'], ['register', '--provider', 'github', '--endpoint', 'https://ghe.example.com/api/v3', '--apply'], ['status']]);
        expect(Object.keys(JSON.parse(await ghe.storeText()).bindings)).toEqual(['https://ghe.example.com/api/v3']);
    });

    test('register-forge refuses what no run can fix and leaves the store as it was — another forge\'s binding, a detached endpoint, a corrupt store, no declared forge, a declaration changed since the run read it; the CLI\'s own refusal and a CLI that does not answer fail with their reason', async () => {
        const
            {recordPath, record} = await scratch(),
            declared             = {authProvider: 'github', endpoint: 'https://api.github.com'},
            input                = {...forgeContext, declared, declaredReason: null},
            refusal              = async (plane, effectInput = input) => {
                const
                    before = await plane.storeText().catch(() => null),
                    result = await applyEffect({effectId: EFFECT_IDS.registerForge, input: effectInput, record, recordPath, host: plane.host});

                expect(plane.cli(), 'refused on the read: nothing mutates').toEqual([['status']]);
                expect(await plane.storeText().catch(() => null)).toBe(before);
                expect(result.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);

                return result.receipt.reason;
            };

        const gitlab = await forgePlane();

        gitlab.admin('init', '--apply');
        gitlab.admin('register', '--provider', 'gitlab', '--endpoint', 'https://api.github.com', '--apply');
        expect(await refusal(gitlab)).toBe('https://api.github.com is bound to a GitLab connection, not GitHub — only a fresh plane recovers it');

        const detached = await forgePlane();

        detached.admin('init', '--apply');
        detached.admin('register', '--provider', 'github', '--endpoint', 'https://api.github.com', '--apply');
        detached.admin('detach', '--endpoint', 'https://api.github.com', '--apply');
        expect(await refusal(detached)).toBe('https://api.github.com was detached from the plane, and never binds again — only a fresh plane recovers it');

        const corrupt = await forgePlane();

        await fs.writeFile(path.join(corrupt.dataDir, 'forge-connections.json'), '{"schema":1');
        expect(await refusal(corrupt)).toBe('the plane\'s connection registry cannot be used, and is never replaced: it is not valid JSON — only a fresh plane recovers it');

        expect(await refusal(await forgePlane({NEO_AUTH_MODE: 'oidc'}), {...forgeContext, declared: null, declaredReason: null}))
            .toBe('the plane\'s auth mode \'oidc\' admits no GitHub or GitLab PAT, so no seat can be owned on it — choose a profile that admits one');
        expect(await refusal(await forgePlane({NEO_AUTH_MODE: 'github-pat', NEO_AUTH_GITHUB_API_BASE_URL: 'https://ghe.example.com/api/v3'})))
            .toBe('the plane now declares GitHub at https://ghe.example.com/api/v3: a new run registers it');

        const
            answers = [{ok: true, declared, declaredReason: null, state: 'absent', reason: null, binding: null, tombstoned: false}, {ok: false, refused: 'already-initialized', reason: 'the store exists'}],
            racing  = createHost({now: () => NOW, run: async () => {
                const answer = answers.shift();

                if (answer.ok) {
                    return {stdout: JSON.stringify(answer), stderr: ''};
                }

                throw Object.assign(new Error('Command failed'), {stdout: JSON.stringify(answer)});
            }}),
            silent  = createHost({now: () => NOW, run: async () => { throw new Error('service "fleet-server" is not running') }});

        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: racing})).receipt.reason).toBe('the plane refused \'init\': the store exists — a new run reads the registry first');
        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: silent})).receipt.reason).toBe('the plane\'s connection registry did not answer: service "fleet-server" is not running — a new run asks again');
    });

    test('forgeObservation: the declared endpoint bound to its forge is present with the binding\'s digest; anything else is absent in the row\'s words, a refusal in the words the effect refuses with', () => {
        const
            declared = {authProvider: 'github', endpoint: 'https://api.github.com'},
            status   = fields => ({ok: true, declared, declaredReason: null, state: 'ok', reason: null, binding: null, tombstoned: false, ...fields});

        expect(forgeObservation(status({binding: {connectionId: 'c1', authProvider: 'github'}}))).toEqual({present: true, digest: contentDigest('github https://api.github.com c1'), problem: null});
        expect(forgeObservation(status({state: 'absent'}))).toEqual({present: false, reason: 'the plane\'s GitHub connection is not registered yet'});
        expect(forgeObservation(status())).toEqual({present: false, reason: 'nothing binds https://api.github.com yet'});
        expect(forgeObservation(status({binding: {connectionId: 'c2', authProvider: 'gitlab'}}))).toEqual({present: false, reason: 'https://api.github.com is bound to a GitLab connection, not GitHub — only a fresh plane recovers it'});
        expect(forgeObservation(status({state: 'corrupt', reason: 'it is not valid JSON'})).reason).toBe('the plane\'s connection registry cannot be used, and is never replaced: it is not valid JSON — only a fresh plane recovers it');
        expect(forgeObservation(status({declared: null, declaredReason: 'no forge here'}))).toEqual({present: false, reason: 'no forge here'});
        expect(forgeObservation(status({declared: null}))).toEqual({present: false, reason: 'the plane declares no GitHub or GitLab PAT, so no seat can be owned on it — choose a profile that admits one'});
        // an id outside the display map prints as it is, never silently as GitHub
        expect(forgeObservation(status({declared: {authProvider: 'gitea', endpoint: 'https://git.example.com/api/v1'}, state: 'absent'})).reason).toBe('the plane\'s gitea connection is not registered yet');

        // a refusal or an incomplete envelope is no evidence about the plane: its own reason, never a no-PAT claim
        expect(() => forgeObservation({ok: false, refused: 'unknown-command', reason: 'status is not supported'}))
            .toThrow('the plane\'s connection registry refused \'status\': status is not supported — a new run asks again');
        expect(() => forgeObservation({})).toThrow('the plane\'s connection registry answered an incomplete status — a new run asks again');
        expect(() => forgeObservation({ok: true, declared})).toThrow('the plane\'s connection registry answered an incomplete status — a new run asks again');
    });

    test('register-forge accepts only the binding of the declaration it set out to register: a declaration changed at the final read refuses, an unchanged one is accepted, an unreadable status mutates nothing', async () => {
        const
            {recordPath, record} = await scratch(),
            declared             = {authProvider: 'github', endpoint: 'https://api.github.com'},
            input                = {...forgeContext, declared, declaredReason: null},
            statusOf             = fields => ({ok: true, declared, declaredReason: null, state: 'ok', reason: null, binding: null, tombstoned: false, ...fields}),
            scripted             = finalStatus => {
                const answers = [statusOf({state: 'absent'}), {ok: true}, {ok: true, connectionId: 'c1'}, finalStatus];

                return {
                    calls: answers,
                    host : createHost({now: () => NOW, run: async () => ({stdout: JSON.stringify(answers.shift()), stderr: ''})})
                };
            };

        const changed = scripted(statusOf({declared: {authProvider: 'gitlab', endpoint: 'https://api.github.com'}, binding: {connectionId: 'c9', authProvider: 'gitlab'}}));

        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: changed.host})).receipt)
            .toMatchObject({outcome: RECEIPT_OUTCOMES.failed, reason: 'the plane now declares GitLab at https://api.github.com: a new run registers it'});
        expect(changed.calls, 'the final read was taken').toHaveLength(0);

        const same = scripted(statusOf({binding: {connectionId: 'c1', authProvider: 'github'}}));

        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: same.host})).receipt)
            .toMatchObject({outcome: RECEIPT_OUTCOMES.accepted, digest: contentDigest('github https://api.github.com c1'), references: ['forge-connection:c1']});

        const
            commands = [],
            refusing = createHost({now: () => NOW, run: async (bin, args) => {
                commands.push(args.slice(args.indexOf('node') + 2));
                throw Object.assign(new Error('Command failed'), {stdout: JSON.stringify({ok: false, refused: 'unknown-command', reason: 'status is not supported'})});
            }});

        expect((await applyEffect({effectId: EFFECT_IDS.registerForge, input, record, recordPath, host: refusing})).receipt)
            .toMatchObject({outcome: RECEIPT_OUTCOMES.failed, reason: 'the plane\'s connection registry refused \'status\': status is not supported — a new run asks again'});
        expect(commands, 'nothing mutates behind an unreadable status').toEqual([['status']]);
    });

    test('renderEnvFile sorts by key and refuses a non-env name or a multi-line value; probePort reads a listener and a closed port', async () => {
        expect(renderEnvFile({B: '2', A: '1'})).toBe('A=1\nB=2\n');
        expect(() => renderEnvFile({'not-a-key': 'x'})).toThrow(/is not an env name/);
        expect(() => renderEnvFile({A: 'one\ntwo'})).toThrow(/single-line/);
        expect(() => renderEnvFile(['A=1'])).toThrow(/must be an object/);

        // a hand-written carrier keeps every other line; an entry replaces its first line, drops repeats, or is appended
        const handWritten = '# operator\nB="kept as is"\nA=old\nC=${FROM_SHELL}\nA=repeat\n\n';
        expect(patchEnvFile(handWritten, {A: 'new', Z: 'added'})).toBe('# operator\nB="kept as is"\nA=new\nC=${FROM_SHELL}\n\nZ=added\n');
        expect(patchEnvFile(patchEnvFile(handWritten, {A: 'new'}), {A: 'new'})).toBe(patchEnvFile(handWritten, {A: 'new'}));
        expect(() => patchEnvFile(handWritten, {A: 'one\ntwo'})).toThrow(/single-line/);

        const server = net.createServer();

        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

        const {port} = server.address();

        expect(await probePort({port})).toEqual({open: true, reason: null});
        await new Promise(resolve => server.close(resolve));

        const closed = await probePort({port, timeoutMs: 500});

        expect(closed.open).toBe(false);
        expect(closed.reason).toMatch(/ECONNREFUSED|no answer/);
    });

    test('ADR 0041 §3: the record carries the run\'s verification section through the one writer, owner-only and in one write with its receipt; a rebinding retires it into history with the receipts; the pure helper refuses a non-object', async () => {
        const
            {recordPath, host, record} = await scratch(),
            section                    = {runId: RUN_ID, planeId: 'plane-a', sessionId: null, attempt: {marker: 'mk-1', dispatchedAt: 't0'}, memory: null, readback: null, recall: null, priorAttempts: []},
            receipt                    = {effectId: EFFECT_IDS.verify, outcome: RECEIPT_OUTCOMES.pending, resumable: true, inputDigest: contentDigest('mk-1'), startedAt: 't0', reason: 'dispatching'};

        expect(record.verification).toBeNull();

        const {record: written} = await recordVerification({record, recordPath, host, verification: section, receipt});

        expect(written.verification).toEqual(section);
        expect(findReceipt(written, EFFECT_IDS.verify)).toEqual(receipt);
        expect(record.verification).toBeNull(); // the input is never mutated
        expect(await modeOf(recordPath)).toBe(SECRET_FILE_MODE);
        expect((await readSetupRecord(recordPath, {fsModule: fs})).record).toEqual(written);

        // a rebinding to another target retires the section with the receipts — another run never reads this run's witness as its own
        const retired = retireCurrentProof(written, {target: {...target, planeId: 'plane-b'}, recipeVersion: RECIPE_VERSION, reason: RETIRE_REASONS.targetChanged, now: () => NOW});

        expect(retired.verification).toBeNull();
        expect(retired.receipts).toEqual([]);
        expect(retired.history[0]).toMatchObject({reason: RETIRE_REASONS.targetChanged, verification: section, receipts: [receipt]});

        expect(withVerification(written, null).verification).toBeNull();
        expect(() => withVerification(written, 'yes')).toThrow('withVerification: verification must be an object or null.');
    });

    test('desktop-wake consent validation, write-env recordsStateDir 0700 preparation and safety refusal, and start-wake-receiver effect', async () => {
        const
            {root, recordPath, host, record} = await scratch(),
            envPath                          = path.join(root, 'config', 'local-agent-os.env'),
            stateDir                         = path.join(root, 'wake-receiver'),
            symDir                           = path.join(root, 'sym-wake'),
            consented                        = await recordConsent({stepId: 'desktop-wake', answer: 'enabled', record, recordPath, host});

        expect(consented.consent.answer).toBe('enabled');
        await expect(recordConsent({stepId: 'desktop-wake', answer: 'maybe', record, recordPath, host})).rejects.toThrow(/must be 'enabled' or 'declined'/);
        expect(EFFECT_IDS.startWakeReceiver).toBe('start-wake-receiver');
        expect(hostEffectHandlers[EFFECT_IDS.startWakeReceiver].describe({plistPath: '/Users/op/Library/LaunchAgents/com.neomjs.agent-os-wake.plist'})).toContain('com.neomjs.agent-os-wake');

        const env = await applyEffect({
            effectId: EFFECT_IDS.writeEnv,
            input   : {path: envPath, recordsStateDir: stateDir, entries: {NEO_PLANE_ID: 'plane-a', NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: path.join(stateDir, 'records')}},
            record  : consented.record,
            recordPath,
            host
        });

        expect(env.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(env.receipt.references).toEqual([envPath, path.join(stateDir, 'records')]);
        expect(await modeOf(path.join(stateDir, 'records'))).toBe(0o700);

        await fs.symlink(stateDir, symDir);

        const refused = await applyEffect({
            effectId: EFFECT_IDS.writeEnv,
            input   : {path: path.join(root, 'config', 'second.env'), recordsStateDir: symDir, entries: {NEO_PLANE_ID: 'plane-a'}},
            record  : env.record,
            recordPath,
            host
        });

        expect(refused.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(refused.receipt.reason).toMatch(/symbolic link/);
        await expect(fs.access(path.join(root, 'config', 'second.env'))).rejects.toThrow();

        // Tenant family roster directory preparation: creates 0700 dir, preserves existing file, refuses symlink
        const
            rosterDir    = path.join(root, 'tenant-family-roster'),
            symRosterDir = path.join(root, 'sym-roster'),
            rosterEnv    = await applyEffect({
                effectId: EFFECT_IDS.writeEnv,
                input   : {
                    path                 : path.join(root, 'config', 'roster.env'),
                    recordsStateDir      : stateDir,
                    tenantFamilyRosterDir: rosterDir,
                    entries              : {
                        NEO_PLANE_ID                      : 'plane-a',
                        NEO_TENANT_FAMILY_ROSTER_HOST_DIR : rosterDir,
                        NEO_WAKE_RECEIVER_RECORDS_HOST_DIR: path.join(stateDir, 'records')
                    }
                },
                record  : env.record,
                recordPath,
                host
            });

        expect(rosterEnv.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(rosterEnv.receipt.references).toEqual([path.join(root, 'config', 'roster.env'), path.join(stateDir, 'records'), rosterDir]);
        expect(await modeOf(rosterDir)).toBe(0o700);

        const rosterFile = path.join(rosterDir, 'tenant-family-roster.json');
        await fs.writeFile(rosterFile, '{"version":1,"seats":[]}\n', {mode: 0o644});
        await fs.chmod(rosterDir, 0o755);

        const tightened = await applyEffect({
            effectId: EFFECT_IDS.writeEnv,
            input   : {
                path                 : path.join(root, 'config', 'roster-tightened.env'),
                tenantFamilyRosterDir: rosterDir,
                entries              : {NEO_PLANE_ID: 'plane-b', NEO_TENANT_FAMILY_ROSTER_HOST_DIR: rosterDir}
            },
            record  : rosterEnv.record,
            recordPath,
            host
        });

        expect(tightened.receipt.outcome).toBe(RECEIPT_OUTCOMES.accepted);
        expect(await modeOf(rosterDir)).toBe(0o700);
        expect(await fs.readFile(rosterFile, 'utf8')).toBe('{"version":1,"seats":[]}\n');

        await fs.symlink(rosterDir, symRosterDir);

        const refusedRoster = await applyEffect({
            effectId: EFFECT_IDS.writeEnv,
            input   : {
                path                 : path.join(root, 'config', 'roster-sym.env'),
                tenantFamilyRosterDir: symRosterDir,
                entries              : {NEO_PLANE_ID: 'plane-c', NEO_TENANT_FAMILY_ROSTER_HOST_DIR: symRosterDir}
            },
            record  : tightened.record,
            recordPath,
            host
        });

        expect(refusedRoster.receipt.outcome).toBe(RECEIPT_OUTCOMES.failed);
        expect(refusedRoster.receipt.reason).toMatch(/symbolic link/);
        await expect(fs.access(path.join(root, 'config', 'roster-sym.env'))).rejects.toThrow();
    });
});

test.describe('the default runner, as the terminal wizard and the app use it (#2551)', () => {
    const BARE = '/usr/bin:/bin:/usr/sbin:/sbin'; // what macOS hands an app from the Dock

    test('the placement readers understand what it resolves: real commands, real answers', async () => {
        const readers = createDefaultReaders({run: createHost().run});

        expect((await readers.statfs()).rootFreeBytes).toBeGreaterThan(0);
        expect((await readers.swap()).swapUsedBytes).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(await readers.hostUse())).toBe(true)
    });

    test('with macOS\'s bare PATH it finds a tool in the folders people install to', async () => {
        const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-setup-tools-'));

        for (const dir of ['.docker/bin', '.orbstack/bin', '.lmstudio/bin']) {
            const tool = `neo-test-${dir.slice(1, 4)}`;

            await fs.mkdir(path.join(homeDir, dir), {recursive: true});
            await fs.writeFile(path.join(homeDir, dir, tool), '#!/bin/sh\necho "found $1"\n', {mode: 0o755});

            expect((await createHost({env: {PATH: BARE}, homeDir}).run(tool, ['me'])).stdout).toBe('found me\n')
        }

        await expect(createHost({env: {PATH: BARE}, homeDir}).run('neo-test-nowhere', [])).rejects.toThrow('ENOENT')
    });

    test('a PATH with folders of its own reaches the command unchanged, and so does the rest of the environment', async () => {
        const {stdout} = await createHost({env: {NEO_TEST_WORD: 'kept', PATH: '/custom/bin:/usr/bin:/bin'}, homeDir: '/home/somebody'}).run('/usr/bin/env', []);

        expect(stdout.split('\n')).toEqual(expect.arrayContaining(['NEO_TEST_WORD=kept', 'PATH=/custom/bin:/usr/bin:/bin']))
    });

    test('the rule: each missing folder once and last, behind the organism\'s own', () => {
        expect(normalizeAmbientPath(BARE)).toBe(`${BARE}:/opt/homebrew/bin:/usr/local/bin`);
        expect(normalizeAmbientPath(`/app/shims:/usr/local/bin:${BARE}`)).toBe(`/app/shims:/usr/local/bin:${BARE}:/opt/homebrew/bin`);
        expect(normalizeAmbientPath('/bin')).toBe('/bin');
        expect(normalizeAmbientPath('')).toBe('');
        expect(setupToolDirs('/Users/somebody')).toEqual(['/opt/homebrew/bin', '/usr/local/bin', '/Users/somebody/.docker/bin', '/Users/somebody/.orbstack/bin', '/Users/somebody/.lmstudio/bin'])
    })
});
