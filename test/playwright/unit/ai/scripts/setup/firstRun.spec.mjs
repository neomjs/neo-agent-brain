import {expect, test}  from '@playwright/test';
import {execFile}      from 'node:child_process';
import fs              from 'node:fs/promises';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify}     from 'node:util';
import {
    PLANE_MEMORY_CORE_PATH,
    fakeHostObservers,
    hostLayout,
    inspectRunningComposeRecordsMount,
    main,
    observeRunningCompose,
    parseArgs,
    productionObservers,
    renderText
} from '../../../../../../ai/scripts/setup/firstRun.mjs';
import {RECIPE_VERSION, evaluateRecipe}                                                                       from '../../../../../../ai/services/fleet/firstRunRecipe.mjs';
import {composeInvocationDigest, createHost, persistSetupRecord}                                              from '../../../../../../ai/services/fleet/hostEffects.mjs';
import {presets}                                                                                              from '../../../../../../ai/services/fleet/placementPresets.mjs';
import {RUNTIME_GENERATION_PAYLOAD}                                                                           from '../../../../../../ai/services/fleet/runtimeGeneration.mjs';
import {composeContextOf}                                                                                     from '../../../../../../ai/services/fleet/setupOrchestration.mjs';
import {RECEIPT_OUTCOMES, contentDigest, createSetupRecord, findReceipt, runTarget, withConsent, withReceipt} from '../../../../../../ai/services/fleet/setupRunRecord.mjs';
import {WAKE_RECEIVER_ENTRYPOINT, WAKE_RECEIVER_PLIST_NAME}                                                   from '../../../../../../ai/services/fleet/wakeReceiverSetup.mjs';

// The CLI on a fake host: a child process per arm, stdin closed (never a TTY), the record under a temp setup root.

const
    execFileAsync = promisify(execFile),
    here          = path.dirname(fileURLToPath(import.meta.url)),
    brainRoot     = path.resolve(here, '../../../../../..'),
    script        = path.join(brainRoot, 'ai/scripts/setup/firstRun.mjs'),
    PAT           = 'ghp_FAKEPAT0123456789abcdefghijklmnopqrstuv',
    FLEET_PAT     = 'ghp_FAKEFLEETPAT0123456789abcdefghijklmno',
    RUN_ID        = '0f1e2d3c-4b5a-4968-8777-6655443322aa';

async function scratch() {
    const
        root         = await fs.mkdtemp(path.join(os.tmpdir(), 'first-run-cli-')),
        homeDir      = path.join(root, 'home'),
        setupRoot    = path.join(root, 'state', 'setup'),
        patPath      = path.join(root, 'operator', 'plane-pat'),
        fleetPatPath = path.join(root, 'operator', 'fleet-plane-pat');

    await fs.mkdir(homeDir, {recursive: true, mode: 0o700});
    await fs.mkdir(path.dirname(patPath), {recursive: true});
    await fs.writeFile(patPath, `${PAT}\n`, {mode: 0o600});
    await fs.writeFile(fleetPatPath, `${FLEET_PAT}\n`, {mode: 0o600});

    return {root, homeDir, setupRoot, patPath, fleetPatPath, stateRoot: path.join(root, 'state')};
}

/**
 * The fixture names the observers a fake host cannot read for real (the probe, the plane's forge registry,
 * the served plane, the provider round trip, the first persistence); the carrier, the secret files and the
 * compose project are read from the temp layout and the recording runner by the CLI's own fake-host seam.
 */
function greenFake({patPath, fleetPatPath = null, planeId = 'plane-a', dataRoot = '/srv/plane-a', servedPlane = {id: planeId, dataRoot}, done = {queryAnswered: true, persisted: true}, answers = true}) {
    return {
        observers: {
            placement      : {host: {complete: true, availableBytes: 64 * 1073741824, pressure: 'ok'}, guest: null, observed: {}, runningPlane: null},
            forgeConnection: {present: true, digest: null, problem: null},
            servedPlane,
            validation     : {provider: {ok: true, model: 'm'}, embedding: {ok: true, dimension: 1024}},
            // a fake host has no plane to witness through: the witness effect's observation and the terminal read are the fixture's
            verification: {present: true, digest: null, problem: null},
            done
        },
        answers: answers ? {preset: 'local-small', 'plane-credential': patPath, ...(fleetPatPath ? {'fleet-plane-token': fleetPatPath} : {}), 'desktop-wake': 'enabled'} : {}
    };
}

/**
 * One CLI run; `dataRoot: null` omits `--data-root` (the resume that names only the identity), and
 * `named: false` omits all three target flags (the run that names no plane).
 */
async function runCli({setupRoot, stateRoot, homeDir = path.join(path.dirname(stateRoot), 'home'), fake, extra = [], dataRoot = '/srv/plane-a', named = true}) {
    const fakePath = path.join(stateRoot, 'fake-host.json');

    await fs.mkdir(homeDir, {recursive: true});
    await fs.mkdir(stateRoot, {recursive: true});
    await fs.writeFile(fakePath, JSON.stringify(fake));

    const
        target = named ? ['--plane-id', 'plane-a', ...(dataRoot ? ['--data-root', dataRoot] : []), '--endpoint', 'http://127.0.0.1:3102'] : [],
        args   = [script, '--json', '--setup-root', setupRoot, '--state-root', stateRoot, '--run-id', RUN_ID, ...target, '--fake-host', fakePath, ...extra];

    try {
        const {stdout, stderr} = await execFileAsync(process.execPath, args, {cwd: brainRoot, encoding: 'utf8', env: {...process.env, HOME: homeDir, NEO_HOST_SETUP_RECORD_ROOT: ''}});

        return {code: 0, stdout, stderr};
    } catch (error) {
        return {code: error.code, stdout: error.stdout, stderr: error.stderr};
    }
}

test.describe('firstRun CLI', () => {
    test('AC-5: a cold run on a fake host answers the questions, performs the effects, lists every step with status and reason, and exits 0 on a green terminal step', async () => {
        const
            {homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            result                                                 = await runCli({homeDir, setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath})}),
            output                                                 = JSON.parse(result.stdout);

        expect(result.code, result.stderr).toBe(0);
        expect(output.runId).toBe(RUN_ID);
        expect(output.binding).toBe('bound');
        expect(output.steps).toHaveLength(15);

        for (const step of output.steps) {
            expect(typeof step.status, step.id).toBe('string');
            expect(typeof step.reason, step.id).toBe('string');
            expect(step.status, `${step.id}: ${step.reason}`).toBe('ok');
        }
        expect(output.steps.find(step => step.id === 'preset').answer).toBe('local-small');
        expect(output.steps.find(step => step.id === 'plane-credential').answer).toBe(patPath);
        expect(output.steps.find(step => step.id === 'desktop-wake').answer).toBe('enabled');

        // the record: consents and accepted receipts, owner-only, secret-free; the carrier and the secret file, owner-only
        const
            recordText = await fs.readFile(path.join(setupRoot, `${RUN_ID}.json`), 'utf8'),
            record     = JSON.parse(recordText),
            layout     = hostLayout({stateRoot, homeDir});

        expect(recordText).not.toContain(PAT);
        expect(recordText).not.toContain(FLEET_PAT);
        expect(record.consents.map(consent => consent.stepId).sort()).toEqual(['desktop-wake', 'fleet-plane-token', 'plane-credential', 'preset']);
        expect(record.receipts.map(receipt => [receipt.effectId, receipt.outcome])).toEqual([['write-secrets', 'accepted'], ['write-env', 'accepted'], ['compose-up', 'accepted'], ['start-wake-receiver', 'accepted']]);
        expect((await fs.stat(path.join(setupRoot, `${RUN_ID}.json`))).mode & 0o777).toBe(0o600);
        expect(output.steps.find(step => step.id === 'provider-key')).toMatchObject({status: 'ok', reason: "not needed: the 'local-small' preset requires no providerKey"});

        const env = await fs.readFile(layout.envFile, 'utf8');

        // the carrier holds paths, never a value: the admission token, the supplied Fleet bearer, and the 0700 wake records dir
        expect(env).not.toContain(PAT);
        expect(env).not.toContain(FLEET_PAT);
        expect(env).toContain(`NEO_MCP_AUTH_TOKEN_FILE=${layout.secretsDir}/mcp-auth-token\n`);
        expect(env).toContain(`NEO_FLEET_PLANE_TOKEN_FILE=${layout.secretsDir}/fleet-plane-token\n`);
        expect(env).toContain(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${path.join(layout.wakeStateDir, 'records')}\n`);
        expect(env).toContain(`NEO_TENANT_FAMILY_ROSTER_HOST_DIR=${layout.tenantFamilyRosterDir}\n`);
        expect((await fs.stat(path.join(layout.wakeStateDir, 'records'))).mode & 0o777).toBe(0o700);
        expect((await fs.stat(layout.tenantFamilyRosterDir)).mode & 0o777).toBe(0o700);
        expect((await fs.stat(layout.wakeManifestPath)).mode & 0o777).toBe(0o600);
        expect(JSON.parse(await fs.readFile(layout.wakeManifestPath, 'utf8'))).toEqual({schemaVersion: 1, routes: {}});
        expect(await fs.readFile(layout.wakePlistPath, 'utf8')).not.toContain('<!--');
        expect(await fs.readFile(layout.wakePlistPath, 'utf8')).not.toMatch(/__[A-Z0-9_]+__/);
        expect((await fs.stat(layout.wakePlistPath)).mode & 0o777).toBe(0o600);
        expect(env).not.toContain('GEMINI_API_KEY_FILE');
        expect(env).toContain('NEO_PLANE_ID=plane-a\n');
        expect(env).toContain('NEO_PLANE_DATA_ROOT=/srv/plane-a\n');
        expect(env).toContain('NEO_VECTOR_DIMENSION=1024\n');
        expect(env).toContain('NEO_MODEL_PROVIDER=openAiCompatible\n');
        expect(env).toContain('NEO_LOCAL_AGENT_OS_EMBEDDING_MODEL=text-embedding-qwen3-embedding-0.6b\n');
        expect((await fs.stat(layout.envFile)).mode & 0o777).toBe(0o600);
        // the admission PAT and the supplied Fleet PAT are written unchanged, both owner-only
        expect(await fs.readFile(path.join(layout.secretsDir, 'mcp-auth-token'), 'utf8')).toBe(PAT);
        expect(await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8')).toBe(FLEET_PAT);
        expect((await fs.stat(path.join(layout.secretsDir, 'mcp-auth-token'))).mode & 0o777).toBe(0o600);
        expect((await fs.stat(path.join(layout.secretsDir, 'fleet-plane-token'))).mode & 0o777).toBe(0o600);
        await expect(fs.access(path.join(layout.secretsDir, 'gemini-api-key'))).rejects.toThrow();

        // the compose invocation went through the recording runner, in the checkout's deploy folder
        const calls = JSON.parse(await fs.readFile(path.join(setupRoot, 'fake-run.json'), 'utf8'));

        expect(calls).toEqual([{command: 'docker', args: ['compose', '-p', 'neo-local-agent-os', '--env-file', layout.envFile, '-f', 'docker-compose.yml', '-f', 'docker-compose.local-agent-os.yml', '--profile', 'cloud', '--profile', 'fleet', '--profile', 'ingress', 'up', '-d', '--wait'], cwd: path.join(brainRoot, 'deploy', 'cloud')}]);

        // a resumed run discovers the receiver cleanly, bootstraps zero extra listeners, and exits 0
        const
            resumed        = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath})}),
            launchdHistory = JSON.parse(await fs.readFile(path.join(setupRoot, 'fake-launchd.json'), 'utf8')).calls;

        expect(resumed.code).toBe(0);
        expect(JSON.parse(await fs.readFile(path.join(setupRoot, 'fake-run.json'), 'utf8'))).toHaveLength(1);
        expect(launchdHistory.filter(entry => entry.args[0] === 'bootstrap')).toHaveLength(1);
        expect(JSON.parse(resumed.stdout).steps.find(step => step.id === 'write-env').reason).toBe('observed; matches the accepted receipt');
        expect(JSON.parse(resumed.stdout).steps.find(step => step.id === 'start-wake-receiver').reason).toBe('observed; matches the accepted receipt');
    });

    test('the exit code reflects the terminal step: a failed terminal observation exits 1; unanswered questions without a TTY exit 2 and never prompt', async () => {
        const
            {setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            failed                                        = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath, done: {queryAnswered: true, persisted: false, reason: 'nothing persisted yet'}})});

        expect(failed.code).toBe(1);
        expect(JSON.parse(failed.stdout).steps.find(step => step.id === 'done')).toMatchObject({status: 'failed', reason: 'nothing persisted yet'});

        // nothing serves yet, nothing answered, no TTY: the questions stay pending, no effect runs, no prompt blocks the process
        const
            fresh   = await scratch(),
            pending = await runCli({setupRoot: fresh.setupRoot, stateRoot: fresh.stateRoot, fake: greenFake({patPath: fresh.patPath, answers: false, servedPlane: {throw: 'connection refused'}, done: {throw: 'no plane to ask'}})}),
            output  = JSON.parse(pending.stdout);

        expect(pending.code).toBe(2);
        expect(output.steps.find(step => step.id === 'preset')).toMatchObject({status: 'pending', reason: 'unanswered'});
        expect(output.steps.find(step => step.id === 'write-env')).toMatchObject({status: 'pending'});
        expect(output.steps.find(step => step.id === 'served-plane')).toMatchObject({status: 'unknown', reason: 'connection refused'});
        expect(output.steps.find(step => step.id === 'done')).toMatchObject({status: 'unknown', reason: 'no plane to ask'});
        await expect(fs.access(path.join(fresh.stateRoot, 'config'))).rejects.toThrow();
    });

    test('a wrong plane answering fails the served-plane step and exits 1; a record bound to another target is retired into history', async () => {
        const
            {setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            first                                         = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath})}),
            wrong                                         = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath, planeId: 'plane-b'})}),
            output                                        = JSON.parse(wrong.stdout);

        expect(first.code).toBe(0);
        expect(wrong.code).toBe(1);
        expect(output.steps.find(step => step.id === 'served-plane')).toMatchObject({status: 'failed'});
        expect(output.steps.find(step => step.id === 'served-plane').reason).toMatch(/a different plane is answering/);

        const
            rebound = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath, planeId: 'plane-c', dataRoot: '/srv/plane-c'}), extra: ['--plane-id', 'plane-c', '--data-root', '/srv/plane-c']}),
            record  = JSON.parse(await fs.readFile(path.join(setupRoot, `${RUN_ID}.json`), 'utf8'));

        expect(rebound.stderr).toMatch(/target-mismatch; prior consents and receipts retired into history/);
        expect(record.history).toHaveLength(1);
        expect(record.history[0].reason).toBe('target-changed');
        expect(record.target.planeId).toBe('plane-c');
    });

    test('a resume that names only the identity keeps the record\'s bound root: a different served root still fails, a matching one resumes, and the explicit mismatch control stands', async () => {
        const
            {setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            first                                         = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath})}),
            // the same run without --data-root while the plane answers with the identity over another root
            idOnly   = await runCli({setupRoot, stateRoot, dataRoot: null, fake: greenFake({patPath, fleetPatPath, servedPlane: {id: 'plane-a', dataRoot: '/srv/plane-b'}})}),
            idOnlyOk = await runCli({setupRoot, stateRoot, dataRoot: null, fake: greenFake({patPath, fleetPatPath})}),
            explicit = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath, servedPlane: {id: 'plane-a', dataRoot: '/srv/plane-b'}})});

        expect(first.code).toBe(0);
        expect(idOnly.code).toBe(1);
        expect(JSON.parse(idOnly.stdout).target).toEqual({planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'});
        expect(JSON.parse(idOnly.stdout).steps.find(step => step.id === 'served-plane')).toMatchObject({status: 'failed'});
        expect(JSON.parse(idOnly.stdout).steps.find(step => step.id === 'served-plane').reason).toMatch(/same identity, different storage/);
        expect(idOnlyOk.code).toBe(0);
        expect(JSON.parse(idOnlyOk.stdout).binding).toBe('bound');
        expect(explicit.code).toBe(1);
        // the record stayed bound to its root throughout: nothing was retired
        expect(JSON.parse(await fs.readFile(path.join(setupRoot, `${RUN_ID}.json`), 'utf8')).history).toHaveLength(0);
    });

    test('a pasted token given as the credential answer is refused before the consent write and never appears in the record, stdout or stderr; a directory, a relative or a missing path are refused by their own rule; the real file is admitted', async () => {
        const
            {root, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            PASTED                                              = 'FAKE_PASTED_PAT_DO_NOT_STORE_20261002',
            fake                                                = greenFake({patPath, fleetPatPath, servedPlane: {throw: 'connection refused'}, done: {throw: 'no plane to ask'}}),
            pasted                                              = await runCli({setupRoot, stateRoot, fake: {...fake, answers: {preset: 'local-small', 'plane-credential': PASTED}}}),
            recordText                                          = await fs.readFile(path.join(setupRoot, `${RUN_ID}.json`), 'utf8');

        expect(pasted.code).toBe(2);
        expect(pasted.stderr).toContain('plane-credential: not the absolute path of a file; the value was not recorded');
        expect(pasted.stderr).not.toContain(PASTED);
        expect(pasted.stdout).not.toContain(PASTED);
        expect(recordText).not.toContain(PASTED);
        expect(JSON.parse(pasted.stdout).steps.find(step => step.id === 'plane-credential')).toMatchObject({status: 'pending', reason: 'unanswered'});
        expect(JSON.parse(recordText).consents.map(consent => consent.stepId)).toEqual(['preset']);
        await expect(fs.access(path.join(stateRoot, 'config'))).rejects.toThrow();

        const
            dir      = await runCli({setupRoot, stateRoot, fake: {...fake, answers: {'plane-credential': path.dirname(patPath)}}}),
            relative = await runCli({setupRoot, stateRoot, fake: {...fake, answers: {'plane-credential': 'operator/plane-pat'}}}),
            missing  = await runCli({setupRoot, stateRoot, fake: {...fake, answers: {'plane-credential': path.join(root, 'missing')}}}),
            admitted = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath})});

        expect(dir.stderr).toContain('plane-credential: the path is not a regular file; the value was not recorded');
        expect(relative.stderr).toContain('plane-credential: not the absolute path of a file; the value was not recorded');
        expect(missing.stderr).toContain('plane-credential: no readable file at that path; the value was not recorded');
        expect(admitted.code).toBe(0);
        expect(JSON.parse(admitted.stdout).steps.find(step => step.id === 'plane-credential').answer).toBe(patPath);
    });

    test('a pending receipt left on disk resumes through the CLI as reconcile-required with JSON output and no replay: the plane\'s own effect stays so under a wrong plane and the halt is reported, a matching observation settles it; a host-file effect settles by its own observation with no plane answering (ADR 0041 §3, the renderer\'s half)', async () => {
        const
            {setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            recordPath                                    = path.join(setupRoot, `${RUN_ID}.json`),
            callsPath                                     = path.join(setupRoot, 'fake-run.json'),
            first                                         = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, fleetPatPath})}),
            receiptOf                                     = async effectId => JSON.parse(await fs.readFile(recordPath, 'utf8')).receipts.find(receipt => receipt.effectId === effectId),
            // what a crash between the handler and its receipt leaves on disk: the effect's receipt still pending
            park       = async effectId => {
                const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));

                record.receipts = record.receipts.map(receipt => receipt.effectId === effectId
                    ? {effectId, outcome: 'pending', inputDigest: receipt.inputDigest, ...(receipt.inputKey ? {inputKey: receipt.inputKey} : {}), startedAt: receipt.acceptedAt}
                    : receipt);
                await fs.writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
            };

        expect(first.code).toBe(0);
        await park('compose-up');

        const wrong = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, servedPlane: {id: 'plane-b', dataRoot: '/srv/plane-b'}})});

        expect(wrong.code).toBe(1);
        expect(JSON.parse(wrong.stdout).steps.find(step => step.id === 'compose-up')).toMatchObject({status: 'reconcile-required', effectId: 'compose-up', receipt: 'reconcile-required'});
        expect(await receiptOf('compose-up')).toMatchObject({outcome: 'reconcile-required', reason: expect.stringMatching(/may have run before its receipt was written/)});
        expect(wrong.stderr).toContain('\'compose-up\' was interrupted and is not settled, so nothing runs past it: the served plane does not match the target yet, or the result is not observable');
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(1);

        const settled = await runCli({setupRoot, stateRoot, fake: greenFake({patPath})});

        expect(settled.code).toBe(0);
        expect(JSON.parse(settled.stdout).steps.find(step => step.id === 'compose-up')).toMatchObject({status: 'ok', reason: 'observed; matches the accepted receipt'});
        expect(await receiptOf('compose-up')).toMatchObject({outcome: 'accepted', settledBy: 'observation'});
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(1);

        // a pending receipt whose first resume already matches settles directly
        await park('compose-up');

        const direct = await runCli({setupRoot, stateRoot, fake: greenFake({patPath})});

        expect(direct.code).toBe(0);
        expect(await receiptOf('compose-up')).toMatchObject({outcome: 'accepted', settledBy: 'observation'});
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(1);

        // the carrier is a host file: its own observation settles it while another plane answers
        await park('write-env');

        const file = await runCli({setupRoot, stateRoot, fake: greenFake({patPath, servedPlane: {id: 'plane-b', dataRoot: '/srv/plane-b'}})});

        expect(file.code, 'the served plane still fails the run').toBe(1);
        expect(JSON.parse(file.stdout).steps.find(step => step.id === 'write-env')).toMatchObject({status: 'ok', reason: 'observed; matches the accepted receipt'});
        expect(await receiptOf('write-env')).toMatchObject({outcome: 'accepted', settledBy: 'observation'});
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(1);
    });

    test('an interrupted hosted secret write that left one of its three files stays unsettled and names the missing files; the complete set settles it', async () => {
        const
            {root, homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            keyPath                                                      = path.join(root, 'operator', 'gemini-key'),
            recordPath                                                   = path.join(setupRoot, `${RUN_ID}.json`),
            layout                                                       = hostLayout({stateRoot, homeDir}),
            fake                                                         = greenFake({patPath, fleetPatPath}),
            hosted                                                       = servedPlane => ({...fake, observers: {...fake.observers, servedPlane, validation: {provider: {ok: true, model: 'gemini-3.8-flash'}, embedding: {ok: true, dimension: 3072}}}, answers: {preset: 'hosted', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'provider-key': keyPath, 'desktop-wake': 'enabled'}}),
            cold                                                         = {throw: 'connect ECONNREFUSED 127.0.0.1:3102'},
            secrets                                                      = async () => (await fs.readdir(layout.secretsDir)).sort(),
            stepOf                                                       = run => JSON.parse(run.stdout).steps.find(step => step.id === 'write-secrets');

        await fs.writeFile(keyPath, 'AIzaSENTINELPROVIDERKEY0123456789abcdefgh\n', {mode: 0o600});

        expect((await runCli({setupRoot, stateRoot, fake: hosted(fake.observers.servedPlane)})).code).toBe(0);
        expect(await secrets()).toEqual(['fleet-plane-token', 'gemini-api-key', 'mcp-auth-token']);

        // what an interruption after the first of three atomic file writes leaves: one file, the receipt still pending
        const
            record = JSON.parse(await fs.readFile(recordPath, 'utf8')),
            held   = await Promise.all(['fleet-plane-token', 'gemini-api-key'].map(async name => [name, await fs.readFile(path.join(layout.secretsDir, name), 'utf8')]));

        record.receipts = record.receipts.map(receipt => receipt.effectId === 'write-secrets'
            ? {effectId: 'write-secrets', outcome: 'pending', inputDigest: receipt.inputDigest, ...(receipt.inputKey ? {inputKey: receipt.inputKey} : {}), startedAt: receipt.acceptedAt}
            : receipt);
        await fs.writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
        await Promise.all(held.map(([name]) => fs.rm(path.join(layout.secretsDir, name))));

        const partial = await runCli({setupRoot, stateRoot, fake: hosted(cold)});

        expect(partial.code).toBe(1);
        expect(stepOf(partial)).toMatchObject({status: 'reconcile-required', receipt: 'reconcile-required'});
        expect(partial.stderr).toContain(`'write-secrets' was interrupted and is not settled, so nothing runs past it: missing under ${layout.secretsDir}: fleet-plane-token, gemini-api-key`);
        expect(await secrets(), 'nothing ran over the partial set').toEqual(['mcp-auth-token']);

        // the complete set is the positive control: the same receipt settles by observation
        await Promise.all(held.map(([name, content]) => fs.writeFile(path.join(layout.secretsDir, name), content, {mode: 0o600})));

        const complete = await runCli({setupRoot, stateRoot, fake: hosted(cold)});

        expect(stepOf(complete)).toMatchObject({status: 'ok'});
        expect(JSON.parse(await fs.readFile(recordPath, 'utf8')).receipts.find(receipt => receipt.effectId === 'write-secrets')).toMatchObject({outcome: 'accepted', settledBy: 'observation'})
    });

    test('the secret-file observer reads the consented preset\'s whole set: a partial set is not present and names what is missing, a file readable beyond its owner is a problem', async () => {
        const
            {stateRoot} = await scratch(),
            layout      = hostLayout({stateRoot}),
            observe     = preset => productionObservers({layout, host: createHost()}).secretFiles({}, {record: preset ? {consents: [{stepId: 'preset', answer: preset}]} : null}),
            write       = async (name, mode = 0o600) => { await fs.writeFile(path.join(layout.secretsDir, name), 'x'); await fs.chmod(path.join(layout.secretsDir, name), mode) },
            hostedKey   = (await observe('hosted')).inputKey,
            localKey    = (await observe('local-small')).inputKey;

        expect([hostedKey, localKey].every(key => /^[0-9a-f]{64}$/.test(key)) && hostedKey !== localKey).toBe(true);
        expect((await observe('local-full')).inputKey).toBe(localKey);

        expect(await observe('hosted')).toEqual({present: false, reason: `no secret files under ${layout.secretsDir}`, inputKey: hostedKey});

        await fs.mkdir(layout.secretsDir, {recursive: true});
        await write('mcp-auth-token');

        expect(await observe('hosted')).toEqual({present: false, reason: `missing under ${layout.secretsDir}: fleet-plane-token, gemini-api-key`, inputKey: hostedKey});
        expect(await observe('local-small')).toEqual({present: false, reason: `missing under ${layout.secretsDir}: fleet-plane-token`, inputKey: localKey});

        await write('fleet-plane-token');

        // a local preset's set is complete; the hosted one still lacks its provider key; without a consent the base set is read
        expect(await observe('local-small')).toEqual({present: true, digest: null, problem: null, inputKey: localKey});
        expect(await observe(null)).toEqual({present: true, digest: null, problem: null, inputKey: null});
        expect(await observe('hosted')).toEqual({present: false, reason: `missing under ${layout.secretsDir}: gemini-api-key`, inputKey: hostedKey});

        await write('gemini-api-key', 0o644);

        expect(await observe('hosted')).toEqual({present: true, digest: null, problem: 'gemini-api-key is readable beyond its owner', inputKey: hostedKey})
    });

    test('a record the CLI cannot read is refused by name and left as it is; nothing runs over it', async () => {
        const
            {setupRoot, stateRoot, patPath} = await scratch(),
            recordPath                      = path.join(setupRoot, `${RUN_ID}.json`);

        await fs.mkdir(setupRoot, {recursive: true});
        await fs.writeFile(recordPath, '{not json');

        const refused = await runCli({setupRoot, stateRoot, fake: greenFake({patPath})});

        expect(refused.code).toBe(1);
        expect(refused.stdout).toBe('');
        expect(refused.stderr.startsWith(`record ${recordPath} is malformed: `), refused.stderr).toBe(true);
        expect(refused.stderr.endsWith(': refusing to run over it — move the file away, or name another --run-id\n'), refused.stderr).toBe(true);
        expect(await fs.readFile(recordPath, 'utf8')).toBe('{not json');
        expect(await fs.access(path.join(stateRoot, 'secrets')).then(() => true, () => false), 'no effect ran').toBe(false);
        expect(await fs.access(path.join(setupRoot, 'fake-run.json')).then(() => true, () => false), 'no command ran').toBe(false)
    });

    test('AC-2 end to end: a hosted preset writes the provider key and supplied Fleet PAT as owner-only secrets and points the leaves at the mounts; no secret appears in record, carrier or logs', async () => {
        const
            {root, homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            KEY                                                          = 'AIzaSENTINELPROVIDERKEY0123456789abcdefgh',
            keyPath                                                      = path.join(root, 'operator', 'gemini-key');

        await fs.writeFile(keyPath, `${KEY}\n`, {mode: 0o600});

        const
            fake   = greenFake({patPath, fleetPatPath}),
            hosted = await runCli({homeDir, setupRoot, stateRoot, fake: {...fake, observers: {...fake.observers, validation: {provider: {ok: true, model: 'gemini-3.8-flash'}, embedding: {ok: true, dimension: 3072}}}, answers: {preset: 'hosted', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'provider-key': keyPath, 'desktop-wake': 'enabled'}}}),
            output = JSON.parse(hosted.stdout),
            layout = hostLayout({stateRoot, homeDir}),
            env    = await fs.readFile(layout.envFile, 'utf8');

        expect(hosted.code, hosted.stderr).toBe(0);
        expect(output.steps.find(step => step.id === 'provider-key')).toMatchObject({status: 'ok', answer: keyPath});
        expect(env).toContain(`NEO_GEMINI_API_KEY_FILE=${layout.secretsDir}/gemini-api-key\n`);
        expect(env).toContain('GEMINI_API_KEY_FILE=/run/secrets/gemini-api-key\n');
        expect(env).toContain('NEO_MODEL_PROVIDER=gemini\n');
        expect(env).toContain('NEO_VECTOR_DIMENSION=3072\n');
        expect(env).not.toContain(KEY);
        expect(env).not.toContain(PAT);
        expect(env).not.toContain(FLEET_PAT);
        expect(await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8')).toBe(FLEET_PAT);
        expect(await fs.readFile(path.join(layout.secretsDir, 'gemini-api-key'), 'utf8')).toBe(KEY);
        expect((await fs.stat(path.join(layout.secretsDir, 'gemini-api-key'))).mode & 0o777).toBe(0o600);

        for (const file of [path.join(setupRoot, `${RUN_ID}.json`), path.join(setupRoot, 'fake-run.json')]) {
            const text = await fs.readFile(file, 'utf8');

            expect(text, file).not.toContain(KEY);
            expect(text, file).not.toContain(PAT);
            expect(text, file).not.toContain(FLEET_PAT);
        }
        expect(hosted.stdout).not.toContain(KEY);
        expect(hosted.stdout).not.toContain(FLEET_PAT);
        expect(hosted.stderr).not.toContain(KEY);
        expect(hosted.stderr).not.toContain(FLEET_PAT);
    });

    test('AC-1 & AC-3: missing provider key or missing Fleet PAT in github-pat mode refuses before writing any file', async () => {
        // a hosted answer without a provider key on a host where nothing serves yet: the credential step
        // refuses, no secret and no carrier appear, the run stays pending
        const
            {homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            fake                                                   = greenFake({patPath, fleetPatPath, servedPlane: {throw: 'connection refused'}, done: {throw: 'no plane to ask'}}),
            result                                                 = await runCli({homeDir, setupRoot, stateRoot, fake: {...fake, observers: {...fake.observers, validation: {throw: 'no plane to ask'}}, answers: {preset: 'hosted', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'desktop-wake': 'enabled'}}}),
            layout                                                 = hostLayout({stateRoot, homeDir});

        expect(result.code).toBe(2);
        expect(result.stderr).toMatch(/credentials refused before any write:\n\s+the 'hosted' preset requires a provider key and none was given/);
        await expect(fs.access(layout.envFile)).rejects.toThrow();
        await expect(fs.access(layout.secretsDir)).rejects.toThrow();
        expect(JSON.parse(result.stdout).steps.find(step => step.id === 'provider-key')).toMatchObject({status: 'pending', reason: 'unanswered'});

        // github-pat setup without a Fleet PAT refuses before writing ANY credential, carrier or docker command
        const
            noFleetRun    = await scratch(),
            noFleetLayout = hostLayout({stateRoot: noFleetRun.stateRoot, homeDir: noFleetRun.homeDir}),
            noFleetFake   = greenFake({patPath: noFleetRun.patPath, servedPlane: {throw: 'connection refused'}, done: {throw: 'no plane to ask'}}),
            noFleetRes    = await runCli({
                homeDir  : noFleetRun.homeDir,
                setupRoot: noFleetRun.setupRoot,
                stateRoot: noFleetRun.stateRoot,
                fake     : {...noFleetFake, observers: {...noFleetFake.observers, validation: {throw: 'no plane to ask'}}}
            });

        expect(noFleetRes.code).toBe(2);
        expect(noFleetRes.stderr).toMatch(/credentials refused before any write:/);
        expect(noFleetRes.stderr).toContain('fleetPlaneToken');
        expect(noFleetRes.stderr).toContain('github-pat');
        expect(noFleetRes.stderr).toContain('401');
        expect(noFleetRes.stderr).toContain('NEO_AGENT_IDENTITY');
        await expect(fs.access(noFleetLayout.secretsDir)).rejects.toThrow();
        await expect(fs.access(noFleetLayout.envFile)).rejects.toThrow();
        await expect(fs.access(path.join(noFleetRun.setupRoot, 'fake-run.json'))).rejects.toThrow();
    });

    test('AC-2 CLI flag: --fleet-plane-token supplies the Fleet PAT file unchanged, updates on rotation, and refuses a pasted raw token', async () => {
        const
            {root, homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            layout                                                       = hostLayout({stateRoot, homeDir}),
            fleetPatPathB                                                = path.join(root, 'operator', 'fleet-plane-pat-b'),
            FLEET_PAT_B                                                  = 'ghp_FAKEFLEET_ROTATED_0123456789abcdefghi';

        await fs.writeFile(fleetPatPathB, `${FLEET_PAT_B}\n`, {mode: 0o600});

        const cold = await runCli({
            homeDir,
            setupRoot,
            stateRoot,
            extra: ['--fleet-plane-token', fleetPatPath],
            fake : greenFake({patPath})
        });

        expect(cold.code, cold.stderr).toBe(0);
        expect(await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8')).toBe(FLEET_PAT);
        expect((await fs.stat(path.join(layout.secretsDir, 'fleet-plane-token'))).mode & 0o777).toBe(0o600);
        expect(cold.stdout).not.toContain(FLEET_PAT);
        expect(cold.stderr).not.toContain(FLEET_PAT);

        const rotated = await runCli({
            homeDir,
            setupRoot,
            stateRoot,
            extra: ['--fleet-plane-token', fleetPatPathB],
            fake : greenFake({patPath, answers: false})
        });

        expect(rotated.code, rotated.stderr).toBe(0);
        expect(await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8')).toBe(FLEET_PAT_B);

        const pasted = await runCli({
            homeDir,
            setupRoot,
            stateRoot,
            extra: ['--fleet-plane-token', 'PASTED_FLEET_PAT_NOT_A_PATH'],
            fake : greenFake({patPath, answers: false})
        });

        expect(pasted.code).toBe(1);
        expect(pasted.stderr).toContain('fleet-plane-token: not the absolute path of a file; the value was not recorded');
        expect(pasted.stderr).not.toContain('PASTED_FLEET_PAT_NOT_A_PATH');
        expect(await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8')).toBe(FLEET_PAT_B);
    });

    test('a fake host\'s provider-key answer for a local preset is never recorded: the question is decided after the preset consent (review round 1, RA-2)', async () => {
        const
            {root, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            keyPath                                             = path.join(root, 'operator', 'gemini-key');

        await fs.writeFile(keyPath, 'AIzaFAKEKEY\n', {mode: 0o600});

        const
            fake   = greenFake({patPath, fleetPatPath}),
            local  = await runCli({setupRoot, stateRoot, fake: {...fake, answers: {preset: 'local-small', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'provider-key': keyPath, 'desktop-wake': 'enabled'}}}),
            record = JSON.parse(await fs.readFile(path.join(setupRoot, `${RUN_ID}.json`), 'utf8'));

        expect(local.code, local.stderr).toBe(0);
        expect(record.consents.map(consent => consent.stepId)).toEqual(['preset', 'plane-credential', 'desktop-wake', 'fleet-plane-token']);
        expect(JSON.parse(local.stdout).steps.find(step => step.id === 'provider-key')).toMatchObject({status: 'ok', reason: "not needed: the 'local-small' preset requires no providerKey", answer: null});
    });

    test('parseArgs: defaults under the host state root, env overrides, unknown flags refused; a fake host turns thrown observers into failures', () => {
        const defaults = parseArgs([], {});

        expect(defaults.setupRoot).toBe(path.join(os.homedir(), '.neo-ai', 'setup'));
        expect(defaults.homeDir).toBe(os.homedir());
        expect(defaults.endpoint).toBe('http://127.0.0.1:3102');
        expect(parseArgs(['--setup-root', '/x/setup'], {NEO_HOST_SETUP_RECORD_ROOT: '/env/setup'}).setupRoot).toBe('/x/setup');
        expect(parseArgs([], {NEO_HOST_SETUP_RECORD_ROOT: '/env/setup'}).setupRoot).toBe('/env/setup');
        expect(parseArgs([], {NEO_HOST_STATE_ROOT: '/srv/state'}).setupRoot).toBe('/srv/state/setup');
        expect(parseArgs(['--state-root', '/fixture/volume/data/fleet'], {HOME: '/fixture/users/op'}).homeDir).toBe('/fixture/users/op');
        expect(hostLayout({stateRoot: '/fixture/volume/data/fleet'}).wakePlistPath)
            .toBe(path.join(os.homedir(), 'Library', 'LaunchAgents', WAKE_RECEIVER_PLIST_NAME));
        expect(() => parseArgs(['--bogus'], {})).toThrow(/unknown flag '--bogus'/);
        expect(() => parseArgs(['--plane-id'], {})).toThrow(/needs a value/);
        expect(() => parseArgs(['--fleet-plane-token'], {})).toThrow(/needs a value/);
        expect(parseArgs(['--fleet-plane-token', '/x/fleet-pat'], {}).fleetPlaneToken).toBe('/x/fleet-pat');
        expect(hostLayout({stateRoot: '/srv/state'}).envFile).toBe('/srv/state/config/local-agent-os.env');

        const {observers, answers} = fakeHostObservers({observers: {done: {throw: 'kb unreachable'}, servedPlane: {id: 'p'}}, answers: {preset: 'hosted'}});

        expect(answers).toEqual({preset: 'hosted'});
        return expect(observers.done()).rejects.toThrow('kb unreachable');
    });

    test('the production served-plane observer asks the plane the way its clients do: the Memory Core route, the consented credential as the bearer, the block as observed; no consent sends no bearer, and the recipe keeps the verdict', async () => {
        const
            {patPath}   = await scratch(),
            target      = {planeId: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data', endpoint: 'http://127.0.0.1:3102'},
            served      = {id: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data'},
            calls       = [],
            healthcheck = async options => {
                calls.push(options);

                if (!options.bearerToken) {
                    throw new Error('Streamable HTTP error: Error POSTing to endpoint (HTTP 401)');
                }

                return {status: 'healthy', url: `${options.url}/`, plane: served, timings: {startupMs: 1, timeoutMs: 8000}};
            },
            host       = createHost({now: () => Date.UTC(2026, 9, 3)}),
            observers  = productionObservers({layout: hostLayout({stateRoot: '/srv/state'}), host, healthcheck}),
            consented  = withConsent(createSetupRecord({runId: RUN_ID, target, recipeVersion: RECIPE_VERSION, now: host.now}), {stepId: 'plane-credential', answer: patPath, consentedAt: 't'});

        // bound record with the credential consent: the route, the bearer (trimmed file content), the report flag, no expectations
        await expect(observers.servedPlane(target, {record: consented})).resolves.toEqual({...served, status: 'healthy'});
        expect(calls).toEqual([{url: target.endpoint, mcpPath: PLANE_MEMORY_CORE_PATH, bearerToken: PAT, expectedStatus: 'healthy,degraded', reportServedPlane: true}]);
        expect(PLANE_MEMORY_CORE_PATH).toBe('/mc/mcp');

        // before the consent (or unbound): no bearer leaves the host; the plane's refusal is the observer's thrown reason
        await expect(observers.servedPlane(target, {record: null})).rejects.toThrow('401');
        await expect(observers.servedPlane(target)).rejects.toThrow('401');
        expect(calls.slice(1).map(call => call.bearerToken)).toEqual([null, null]);

        // the recipe's own comparison keeps the verdict: a thrown probe is unknown, a wrong plane is failed — never the other way round
        const
            evaluate = (record, planeId) => evaluateRecipe({target: {...target, planeId}, record, observers: {servedPlane: observers.servedPlane}, presets, now: host.now}).then(result => result.steps.find(step => step.id === 'served-plane')),
            thrown   = await evaluate(null, 'neo-local-canonical'),
            wrong    = await evaluate(withConsent(createSetupRecord({runId: RUN_ID, target: {...target, planeId: 'plane-b'}, recipeVersion: RECIPE_VERSION, now: host.now}), {stepId: 'plane-credential', answer: patPath, consentedAt: 't'}), 'plane-b');

        expect(thrown).toMatchObject({status: 'unknown', reason: expect.stringContaining('401')});
        expect(wrong).toMatchObject({status: 'failed', reason: expect.stringContaining("served plane id is 'neo-local-canonical', expected 'plane-b'")});
    });

    test('the production forge observer reads the registry inside the plane the layout names, and only while that plane runs: before, its row is unknown, never an empty registry', async () => {
        const
            layout  = hostLayout({stateRoot: '/srv/state'}),
            calls   = [],
            running = {plane: null},
            status  = {ok: true, declared: {authProvider: 'github', endpoint: 'https://api.github.com'}, declaredReason: null, state: 'ok', reason: null, binding: {connectionId: 'c1', authProvider: 'github'}, tombstoned: false},
            host    = createHost({now: () => Date.UTC(2026, 9, 6), run: async (command, args, options) => {
                calls.push({command, args, cwd: options?.cwd});

                return {stdout: JSON.stringify(status), stderr: ''};
            }}),
            observers = productionObservers({layout, host, probe: async () => ({host: {complete: true}, guest: null, observed: {}, runningPlane: running.plane})});

        await expect(observers.forgeConnection()).rejects.toThrow('the plane is not running, so its GitHub or GitLab connection cannot be read');
        expect(calls).toEqual([]);

        // the next evaluation's placement read finds the plane up: the registry is read through compose-up's own context
        running.plane = {project: layout.composeProject};
        await observers.placement();

        await expect(observers.forgeConnection()).resolves.toEqual({present: true, digest: contentDigest('github https://api.github.com c1'), problem: null});
        expect(calls).toEqual([{
            command: 'docker',
            args   : ['compose', '-p', layout.composeProject, '--env-file', layout.envFile, ...layout.composeFiles.flatMap(file => ['-f', file]), ...layout.composeProfiles.flatMap(profile => ['--profile', profile]), 'exec', '-T', 'fleet-server', 'node', 'ai/scripts/fleet/forgeConnections.mjs', 'status'],
            cwd    : layout.composeDir
        }]);
    });

    test('AC-1 / AC-4 (observers): validation runs the probe fresh with the consented preset and key file at every call and never reads a receipt; verification and done read this run\'s section — unknown without one, failed with a recorded refusal, ok only with the plane\'s answers', async () => {
        const
            {patPath, root} = await scratch(),
            keyPath         = path.join(root, 'operator', 'provider-key'),
            target          = {planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'},
            probes          = [],
            validate        = async ({preset, providerKey}) => { probes.push({preset: preset.id, providerKey}); return {provider: {ok: true, model: preset.chatModel, reason: null}, embedding: {ok: true, dimension: preset.vectorDimension, reason: null}} },
            host            = createHost({now: () => Date.UTC(2026, 9, 3)}),
            observers       = productionObservers({layout: hostLayout({stateRoot: '/srv/state'}), host, healthcheck: async () => ({plane: {id: 'plane-a', dataRoot: '/srv/plane-a'}}), validate}),
            base            = createSetupRecord({runId: RUN_ID, target, recipeVersion: RECIPE_VERSION, now: host.now});

        await fs.writeFile(keyPath, 'AIzaSyFAKEKEY\n', {mode: 0o600});

        // validation: the consented preset and the key FILE's content, fresh per call
        const hosted = withConsent(withConsent(withConsent(base, {stepId: 'preset', answer: 'hosted', consentedAt: 't'}), {stepId: 'plane-credential', answer: patPath, consentedAt: 't'}), {stepId: 'provider-key', answer: keyPath, consentedAt: 't'});

        await observers.validation(target, {record: hosted});
        await observers.validation(target, {record: hosted});
        expect(probes).toEqual([{preset: 'hosted', providerKey: 'AIzaSyFAKEKEY'}, {preset: 'hosted', providerKey: 'AIzaSyFAKEKEY'}]);
        await expect(observers.validation(target, {record: null})).rejects.toThrow('no preset consented');

        const local = withConsent(base, {stepId: 'preset', answer: 'local-small', consentedAt: 't'});

        await observers.validation(target, {record: local});
        expect(probes.at(-1)).toEqual({preset: 'local-small', providerKey: ''});

        // a receipt-only record proves nothing to validation: with the probe refusing, the retained section changes no answer
        const refusing  = productionObservers({layout: hostLayout({stateRoot: '/srv/state'}), host, validate: async () => ({provider: {ok: false, model: 'm', reason: 'provider down'}, embedding: {ok: false, dimension: null, reason: 'provider down'}})});
        const witnessed = {...hosted, verification: {runId: RUN_ID, planeId: 'plane-a', sessionId: 's', attempt: {marker: 'mk', dispatchedAt: 't0'}, memory: {id: 'mem-1', at: 't1'}, readback: {at: 't2'}, recall: {at: 't3', hit: true}, priorAttempts: []}};

        expect((await refusing.validation(target, {record: witnessed})).provider).toMatchObject({ok: false, reason: 'provider down'});

        // done + verification read the section, never a counter
        await expect(observers.done(target, {record: hosted})).rejects.toThrow('no witness for this run yet');
        expect(await observers.done(target, {record: witnessed})).toEqual({persisted: true, queryAnswered: true, at: 't1', reason: null});
        expect(await observers.verification(target, {record: witnessed})).toEqual({present: true, digest: null, problem: null, inputKey: null, reason: 'the witness has not been written and recalled yet'});
        expect(await observers.verification(target, {record: hosted})).toEqual({present: false, digest: null, problem: null, inputKey: null, reason: 'the verify effect has not run'});

        const composed = outcome => ({...witnessed, receipts: [{effectId: 'compose-up', outcome, inputKey: 'composition-key'}]});

        expect((await observers.verification(target, {record: composed('accepted')})).inputKey).toBe('composition-key');
        expect((await observers.verification(target, {record: composed('pending')})).inputKey).toBeNull();

        const refused = {...witnessed, verification: {...witnessed.verification, memory: null, readback: null, recall: null, attempt: {marker: 'mk', dispatchedAt: 't0', refused: {at: 't1', reason: 'no grant'}}}};

        expect(await observers.done(target, {record: refused})).toEqual({persisted: false, queryAnswered: false, at: null, reason: 'the plane refused the witness write at t1: no grant'});
        expect(await observers.verification(target, {record: refused})).toEqual({present: true, digest: null, problem: 'the plane refused the witness write at t1: no grant', inputKey: null});

        // through the recipe: the witnessed record completes only with the fresh steps ok in the same evaluation
        const step = (await evaluateRecipe({target, record: witnessed, observers: {servedPlane: observers.servedPlane, validation: observers.validation, verification: observers.verification, done: observers.done}, presets, now: host.now})).steps.find(row => row.id === 'done');

        expect(step).toMatchObject({status: 'ok', witnessedAt: 't1'});

        // the plane's health word rides with the identity: the same complete witness against a DEGRADED matching plane
        // does not complete — validation is not asked, done stays pending with the timestamp (bootstrap-record decision §2.5)
        const
            degradedObservers = productionObservers({layout: hostLayout({stateRoot: '/srv/state'}), host, healthcheck: async () => ({status: 'degraded', plane: {id: 'plane-a', dataRoot: '/srv/plane-a'}}), validate: async () => { throw new Error('must not be asked against a degraded plane') }}),
            byId              = steps => Object.fromEntries(steps.map(row => [row.id, row])),
            degradedSteps     = byId((await evaluateRecipe({target, record: witnessed, observers: {servedPlane: degradedObservers.servedPlane, validation: degradedObservers.validation, verification: degradedObservers.verification, done: degradedObservers.done}, presets, now: host.now})).steps);

        expect(await degradedObservers.servedPlane(target, {record: hosted})).toEqual({id: 'plane-a', dataRoot: '/srv/plane-a', status: 'degraded'});
        expect(degradedSteps['served-plane']).toMatchObject({status: 'ok', reason: 'the served identity matches the target; the plane reports itself degraded'});
        expect(degradedSteps.validation).toMatchObject({status: 'unknown', reason: 'not observed: served-plane is degraded'});
        expect(degradedSteps.done).toMatchObject({status: 'pending', witnessedAt: 't1', reason: 'witnessed at t1; served-plane is degraded'});

        // a refused read-only sub-step the section recorded projects as failed with the plane's reason, on the effect row and on done
        const readbackRefused = {...witnessed, verification: {...witnessed.verification, readback: null, recall: null, failure: {step: 'readback', at: 't2', reason: 'viewer lacks READ'}}};

        expect(await observers.verification(target, {record: readbackRefused})).toEqual({present: true, digest: null, problem: 'the plane refused the readback at t2: viewer lacks READ', inputKey: null});
        expect(await observers.done(target, {record: readbackRefused})).toEqual({persisted: true, queryAnswered: false, at: 't1', reason: 'the plane refused the readback at t2: viewer lacks READ'});

        const projected = byId((await evaluateRecipe({target, record: {...readbackRefused, receipts: [{effectId: 'verify', outcome: 'failed', inputDigest: 'x', startedAt: 't0', failedAt: 't2', reason: 'the plane refused the readback: viewer lacks READ'}]}, observers: {servedPlane: observers.servedPlane, validation: observers.validation, verification: observers.verification, done: observers.done}, presets, now: host.now})).steps);

        expect(projected.verify).toMatchObject({status: 'failed', reason: 'the plane refused the readback at t2: viewer lacks READ'});
        expect(projected.done).toMatchObject({status: 'failed', reason: 'the plane refused the readback at t2: viewer lacks READ'});
    });

    test('the text output reads what comes next from the row\'s data, never from its reason: a wait, the witness row\'s exits, and whether a second row is possible', () => {
        const
            row   = (id, status, extra) => ({id, status, reason: 'the same sentence', ...extra}),
            nexts = renderText({recipeVersion: RECIPE_VERSION, target: {planeId: 'plane-a'}, binding: 'bound', steps: [
                row('write-secrets', 'pending',            {waitsFor: null}),
                row('write-env',     'pending',            {waitsFor: 'write-secrets'}),
                row('verify',        'pending',            {waitsFor: 'validation', exits: ['run'], duplicatePossible: false}),
                row('verify',        'pending',            {waitsFor: null, exits: ['run'], duplicatePossible: false}),
                row('verify',        'failed',             {waitsFor: null, exits: ['new-attempt'], duplicatePossible: false}),
                row('verify',        'reconcile-required', {waitsFor: null, exits: ['resume', 'new-attempt'], duplicatePossible: true}),
                row('verify',        'ok',                 {waitsFor: null, exits: [], duplicatePossible: false})
            ]}).split('\n').slice(1, -1).map(line => line.split('the same sentence')[1]);

        expect(nexts).toEqual([
            '',
            ' · waits for write-secrets',
            ' · waits for validation',
            ' · next: a run performs it',
            ' · next: --new-attempt writes the witness again (no duplicate is possible)',
            ' · next: a re-run resumes it and writes nothing, or --new-attempt writes the witness again (a second row on the plane is possible)',
            ''
        ]);
    });

    test('the layout states the profile\'s target once, and the profile\'s compose file agrees with it', async () => {
        const
            {target} = hostLayout({stateRoot: '/srv/state'}),
            compose  = await fs.readFile(path.join(brainRoot, 'deploy/cloud/docker-compose.local-agent-os.yml'), 'utf8'),
            pinned   = `"--expected-plane-id", "${target.planeId}", "--expected-plane-data-root", "${target.dataRoot}"`;

        expect(target).toEqual({planeId: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data', endpoint: 'http://127.0.0.1:3102'});
        // the services' own health checks pin the id and the root the layout declares; a drift fails here
        expect(compose.split(pinned).length - 1, 'both served services pin the declared identity').toBe(2);
        expect(compose).toContain(`- "127.0.0.1:${new URL(target.endpoint).port}:8080"`);
        expect(parseArgs([], {}).endpoint).toBe(target.endpoint);

        // the compose profiles the layout declares are the base file's own; local-model (a container Ollama no preset uses) is not one
        const
            base   = await fs.readFile(path.join(brainRoot, 'deploy/cloud/docker-compose.yml'), 'utf8'),
            inFile = [...base.matchAll(/^    profiles:\n      - ([a-z-]+)$/gm)].map(match => match[1]).sort();

        expect(hostLayout({stateRoot: '/srv/state'}).composeProfiles).toEqual(['cloud', 'fleet', 'ingress']);
        expect(inFile).toEqual(['cloud', 'fleet', 'ingress', 'local-model']);
    });

    test('runTarget: what the invocation names, else what the record is bound to, else the profile\'s plane — whose root comes only with its id', () => {
        const
            profile = hostLayout({stateRoot: '/srv/state'}).target,
            bound   = createSetupRecord({runId: RUN_ID, target: {planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'}, recipeVersion: RECIPE_VERSION, now: () => 0}),
            unbound = createSetupRecord({runId: RUN_ID, target: {}, recipeVersion: RECIPE_VERSION, now: () => 0});

        expect(runTarget({profile})).toEqual(profile);
        expect(runTarget({named: {planeId: null, dataRoot: null, endpoint: null}, profile})).toEqual(profile);
        // a named plane takes nothing of the profile's identity or root
        expect(runTarget({named: {planeId: 'plane-b'}, profile})).toEqual({planeId: 'plane-b', dataRoot: null, endpoint: profile.endpoint});
        // a named root or endpoint wins over the profile's, under the profile's id
        expect(runTarget({named: {dataRoot: '/srv/elsewhere', endpoint: 'http://127.0.0.1:9'}, profile})).toEqual({planeId: profile.planeId, dataRoot: '/srv/elsewhere', endpoint: 'http://127.0.0.1:9'});
        // a resume keeps the record's binding; a record that was never bound takes the profile's
        expect(runTarget({record: bound, named: {}, profile})).toEqual({planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'});
        expect(runTarget({record: unbound, named: {}, profile})).toEqual(profile);
    });

    test('a cold run that names no plane binds the profile\'s target and gets past write-env; the flags still override it', async () => {
        const
            {homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            profile                                                = hostLayout({stateRoot, homeDir}).target,
            cold                                                   = await runCli({homeDir, setupRoot, stateRoot, named: false, fake: greenFake({patPath, fleetPatPath, planeId: profile.planeId, dataRoot: profile.dataRoot})}),
            output                                                 = JSON.parse(cold.stdout),
            record                                                 = JSON.parse(await fs.readFile(path.join(setupRoot, `${RUN_ID}.json`), 'utf8')),
            env                                                    = await fs.readFile(hostLayout({stateRoot, homeDir}).envFile, 'utf8');

        expect(output.target).toEqual(profile);
        expect(record.target).toEqual(profile);
        expect(output.steps.find(step => step.id === 'write-env')).toMatchObject({status: 'ok'});
        expect(output.steps.find(step => step.id === 'served-plane')).toMatchObject({status: 'ok'});
        expect(env).toContain(`NEO_PLANE_ID=${profile.planeId}\n`);
        expect(env).toContain(`NEO_PLANE_DATA_ROOT=${profile.dataRoot}\n`);
        // the whole plane is asked for: the orchestrator, the Fleet service and the ingress, by their profiles
        expect(JSON.parse(await fs.readFile(path.join(setupRoot, 'fake-run.json'), 'utf8'))[0].args.join(' ')).toContain('--profile cloud --profile fleet --profile ingress up -d --wait');

        // the same host with the flags: the named plane, nothing of the profile's
        const other = await scratch();

        expect(JSON.parse((await runCli({setupRoot: other.setupRoot, stateRoot: other.stateRoot, fake: greenFake({patPath: other.patPath, fleetPatPath: other.fleetPatPath})})).stdout).target)
            .toEqual({planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'});
    });

    test('AC-1 / desktop-wake: declining or running on unsupported OS provisions an empty receiver-less 0700 records dir without LaunchAgent, reports wake unavailable, and retires v1 records cleanly', async () => {
        const
            declinedRun = await scratch(),
            declined    = await runCli({
                homeDir  : declinedRun.homeDir,
                setupRoot: declinedRun.setupRoot,
                stateRoot: declinedRun.stateRoot,
                fake     : {...greenFake({patPath: declinedRun.patPath, fleetPatPath: declinedRun.fleetPatPath}), answers: {preset: 'local-small', 'plane-credential': declinedRun.patPath, 'fleet-plane-token': declinedRun.fleetPatPath, 'desktop-wake': 'declined'}}
            }),
            declinedOut    = JSON.parse(declined.stdout),
            declinedLayout = hostLayout({stateRoot: declinedRun.stateRoot, homeDir: declinedRun.homeDir});

        expect(declined.code, declined.stderr).toBe(0);
        expect(declinedOut.steps.find(step => step.id === 'desktop-wake')).toMatchObject({status: 'ok', skipped: true, wakeDeliveryAvailable: false, answer: 'declined'});
        expect(declinedOut.steps.find(step => step.id === 'start-wake-receiver')).toMatchObject({status: 'ok', skipped: true, wakeDeliveryAvailable: false});
        expect(await fs.readFile(declinedLayout.envFile, 'utf8')).toContain(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${path.join(declinedLayout.receiverlessWakeStateDir, 'records')}\n`);
        expect((await fs.stat(path.join(declinedLayout.receiverlessWakeStateDir, 'records'))).mode & 0o777).toBe(0o700);
        await expect(fs.access(declinedLayout.wakePlistPath)).rejects.toThrow();

        // unsupported host OS (linux): skips desktop-wake without requiring consent and exits 0
        const
            linuxRun = await scratch(),
            linux    = await runCli({
                homeDir  : linuxRun.homeDir,
                setupRoot: linuxRun.setupRoot,
                stateRoot: linuxRun.stateRoot,
                fake     : {...greenFake({patPath: linuxRun.patPath, fleetPatPath: linuxRun.fleetPatPath, answers: false}), platform: 'linux', answers: {preset: 'local-small', 'plane-credential': linuxRun.patPath, 'fleet-plane-token': linuxRun.fleetPatPath}}
            }),
            linuxOut    = JSON.parse(linux.stdout),
            linuxLayout = hostLayout({stateRoot: linuxRun.stateRoot, homeDir: linuxRun.homeDir});

        expect(linux.code, linux.stderr).toBe(0);
        expect(linuxOut.steps.find(step => step.id === 'desktop-wake')).toMatchObject({status: 'ok', skipped: true, wakeDeliveryAvailable: false});
        expect(linuxOut.steps.find(step => step.id === 'start-wake-receiver')).toMatchObject({status: 'ok', skipped: true, wakeDeliveryAvailable: false});
        expect(await fs.readFile(linuxLayout.envFile, 'utf8')).toContain(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${path.join(linuxLayout.receiverlessWakeStateDir, 'records')}\n`);
        await expect(fs.access(linuxLayout.wakePlistPath)).rejects.toThrow();

        // v1 record on disk is retired as version-mismatch without conferring desktop-wake install consent
        const legacyRun = await scratch();

        let legacyRec = {...createSetupRecord({runId: RUN_ID, target: {planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'}, recipeVersion: 1}), createdAt: '2026-10-01T00:00:00.000Z'};
        legacyRec = withConsent(legacyRec, {stepId: 'preset', answer: 'local-small', consentedAt: 't'});
        legacyRec = withConsent(legacyRec, {stepId: 'plane-credential', answer: legacyRun.patPath, consentedAt: 't'});
        legacyRec = withReceipt(legacyRec, {effectId: 'compose-up', outcome: 'accepted', inputDigest: 'x', acceptedAt: 't', references: []});

        await fs.mkdir(legacyRun.setupRoot, {recursive: true});
        await fs.writeFile(path.join(legacyRun.setupRoot, `${RUN_ID}.json`), `${JSON.stringify(legacyRec, null, 2)}\n`, {mode: 0o600});

        const
            migrated    = await runCli({homeDir: legacyRun.homeDir, setupRoot: legacyRun.setupRoot, stateRoot: legacyRun.stateRoot, fake: greenFake({patPath: legacyRun.patPath, answers: false, done: {persisted: false, queryAnswered: false}})}),
            migratedOut = JSON.parse(migrated.stdout),
            savedRec    = JSON.parse(await fs.readFile(path.join(legacyRun.setupRoot, `${RUN_ID}.json`), 'utf8'));

        expect(migrated.code).toBe(2);
        expect(migrated.stderr).toMatch(/version-mismatch; prior consents and receipts retired into history/);
        expect(migratedOut.steps.find(step => step.id === 'desktop-wake')).toMatchObject({status: 'pending', answer: null});
        expect(savedRec.recipeVersion).toBe(RECIPE_VERSION);
        expect(savedRec.history).toHaveLength(1);
    });

    test('consent changes (decline -> enable, enable -> decline, unchanged resume) validate and rebind the running Compose stack, while incomplete wake evidence blocks exit 0', async () => {
        const
            {homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            layout                                                 = hostLayout({stateRoot, homeDir}),
            callsPath                                              = path.join(setupRoot, 'fake-run.json'),
            launchdPath                                            = path.join(setupRoot, 'fake-launchd.json'),
            enabledRecords                                         = path.join(layout.wakeStateDir, 'records'),
            disabledRecords                                        = path.join(layout.receiverlessWakeStateDir, 'records');

        // 1. Start declined -> disabled bind, 1 compose call, 0 bootstraps
        const declined = await runCli({
            homeDir,
            setupRoot,
            stateRoot,
            fake: {...greenFake({patPath, fleetPatPath}), answers: {preset: 'local-small', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'desktop-wake': 'declined'}}
        });

        expect(declined.code, declined.stderr).toBe(0);
        expect(await fs.readFile(layout.envFile, 'utf8')).toContain(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${disabledRecords}\n`);
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(1);

        // 2. Unchanged declined resume -> compose count stays 1, bootstrap count 0
        const pausedResume = await runCli({homeDir, setupRoot, stateRoot, fake: greenFake({patPath, answers: false})});

        expect(pausedResume.code, pausedResume.stderr).toBe(0);
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(1);

        // 3. Flip declined -> enabled on the same run -> .env switches to wake-receiver/records, Compose re-applies, receiver bootstraps
        const enabled = await runCli({
            homeDir,
            setupRoot,
            stateRoot,
            extra: ['--desktop-wake', 'enabled'],
            fake : greenFake({patPath, answers: false})
        });

        expect(enabled.code, enabled.stderr).toBe(0);
        expect(await fs.readFile(layout.envFile, 'utf8')).toContain(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${enabledRecords}\n`);
        expect((await fs.stat(enabledRecords)).mode & 0o777).toBe(0o700);
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(2);
        expect(JSON.parse(await fs.readFile(launchdPath, 'utf8')).calls.filter(c => c.args[0] === 'bootstrap')).toHaveLength(1);

        // 4. Unchanged enabled resume -> compose stays 2, bootstrap stays 1
        const enabledResume = await runCli({homeDir, setupRoot, stateRoot, fake: greenFake({patPath, answers: false})});

        expect(enabledResume.code, enabledResume.stderr).toBe(0);
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(2);
        expect(JSON.parse(await fs.readFile(launchdPath, 'utf8')).calls.filter(c => c.args[0] === 'bootstrap')).toHaveLength(1);

        // 5. While enabled, absent, pending-upgrade, or unknown receiver evidence prevents exit 0 even with green witness
        for (const [overrideObs, expectedCode, expectedStatus] of [
            [{present: false, running: false, reason: 'stopped after start'}, 1, 'failed'],
            [{present: true, running: true, upgradePending: true, reason: 'upgrade still pending'}, 2, 'pending'],
            [{throw: 'launchd unavailable'}, 2, 'unknown']
        ]) {
            const blocked = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                fake: {
                    ...greenFake({patPath, answers: false}),
                    observers: {...greenFake({patPath}).observers, wakeReceiver: overrideObs}
                }
            });

            expect(blocked.code).toBe(expectedCode);
            expect(JSON.parse(blocked.stdout).terminal.status).toBe(expectedStatus);
        }

        // 6. Reverse change: enabled -> declined -> .env switches back to wake-receiver-disabled/records and Compose re-applies
        const reversed = await runCli({
            homeDir,
            setupRoot,
            stateRoot,
            extra: ['--desktop-wake', 'declined'],
            fake : greenFake({patPath, answers: false})
        });

        expect(reversed.code, reversed.stderr).toBe(0);
        expect(JSON.parse(reversed.stdout).steps.find(step => step.id === 'desktop-wake')).toMatchObject({status: 'ok', skipped: true, answer: 'declined'});
        expect(JSON.parse(reversed.stdout).steps.find(step => step.id === 'start-wake-receiver')).toMatchObject({status: 'ok', skipped: true});
        expect(await fs.readFile(layout.envFile, 'utf8')).toContain(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${disabledRecords}\n`);
        expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(3);
    });

    test('CLI recovers interrupted install, waits through 250ms delayed readiness, restarts stopped receiver, upgrades runtime generation, preserves queued records, and places LaunchAgent under user HOME independently of --state-root', async () => {
        const
            root         = await fs.mkdtemp(path.join(os.tmpdir(), 'first-run-recovery-')),
            userHome     = path.join(root, 'user-home'),
            external     = path.join(root, 'external-volume', 'data', 'fleet'),
            setupRoot    = path.join(external, 'setup'),
            patPath      = path.join(root, 'operator', 'plane-pat'),
            fleetPatPath = path.join(root, 'operator', 'fleet-plane-pat'),
            layout       = hostLayout({stateRoot: external, homeDir: userHome}),
            queuedFile   = path.join(layout.wakeStateDir, 'records', 'queued-wake-1.json'),
            launchdPath  = path.join(setupRoot, 'fake-launchd.json');

        try {
            await fs.mkdir(userHome, {recursive: true, mode: 0o700});
            await fs.mkdir(path.dirname(patPath), {recursive: true});
            await fs.writeFile(patPath, `${PAT}\n`, {mode: 0o600});
            await fs.writeFile(fleetPatPath, `${FLEET_PAT}\n`, {mode: 0o600});
            await fs.mkdir(path.dirname(queuedFile), {recursive: true, mode: 0o700});
            await fs.writeFile(queuedFile, '{"id":"queued-wake-1"}\n', {mode: 0o600});

            // 1. Interrupt first install right before bootstrap -> pre-mutation custody persisted, exits 1
            const interrupted = await runCli({
                homeDir  : userHome,
                setupRoot,
                stateRoot: external,
                fake     : {
                    ...greenFake({patPath, fleetPatPath}),
                    launchd: {interruptBeforeBootstrap: true}
                }
            });

            expect(interrupted.code).toBe(1);
            expect(await fs.access(layout.wakePlistPath).then(() => true, () => false)).toBe(true);
            expect(layout.wakePlistPath).toBe(path.join(userHome, 'Library', 'LaunchAgents', WAKE_RECEIVER_PLIST_NAME));
            expect(layout.wakePlistPath.startsWith(external)).toBe(false);
            expect(JSON.parse(await fs.readFile(path.join(layout.wakeStateDir, 'setup-custody.json'), 'utf8')).installState).toBe('installing');

            // 2. Resume through ordinary CLI with 250ms delayed listener readiness (exceeds old 2-attempt cap)
            const recovered = await runCli({
                homeDir  : userHome,
                setupRoot,
                stateRoot: external,
                fake     : {
                    ...greenFake({patPath, answers: false}),
                    launchd: {readyDelayMs: 250}
                }
            });

            expect(recovered.code, recovered.stderr).toBe(0);
            expect(JSON.parse(await fs.readFile(path.join(layout.wakeStateDir, 'setup-custody.json'), 'utf8')).installState).toBe('active');
            expect(await fs.readFile(queuedFile, 'utf8')).toBe('{"id":"queued-wake-1"}\n');

            // 3. Stop the previously accepted service -> ordinary CLI restarts it and preserves queued records
            const stoppedState = JSON.parse(await fs.readFile(launchdPath, 'utf8'));

            stoppedState.loaded  = false;
            stoppedState.running = false;
            await fs.writeFile(launchdPath, `${JSON.stringify(stoppedState, null, 2)}\n`, {mode: 0o600});

            const restarted = await runCli({homeDir: userHome, setupRoot, stateRoot: external, fake: greenFake({patPath, answers: false})});

            expect(restarted.code, restarted.stderr).toBe(0);
            expect(await fs.readFile(queuedFile, 'utf8')).toBe('{"id":"queued-wake-1"}\n');

            const bootstrapsAfterRestart = JSON.parse(await fs.readFile(launchdPath, 'utf8')).calls.filter(c => c.args[0] === 'bootstrap').length;

            // 4. Interrupted runtime generation upgrade -> pre-mutation custody preserves previousOwned and ordinary CLI recovers cleanly
            const
                gen2Id      = 'd'.repeat(64),
                gen2Dir     = path.join(root, 'gen2', gen2Id),
                gen2Root    = path.join(gen2Dir, RUNTIME_GENERATION_PAYLOAD, 'brain'),
                gen2Exec    = path.join(gen2Dir, RUNTIME_GENERATION_PAYLOAD, 'bin', 'node'),
                runtimeSpec = {generation: {id: gen2Id, directory: gen2Dir, runtimeRoot: gen2Root, executable: gen2Exec, payloadDigest: 'e'.repeat(64)}};

            await fs.mkdir(path.join(gen2Root, 'ai', 'daemons', 'wake'), {recursive: true});
            await fs.writeFile(path.join(gen2Root, WAKE_RECEIVER_ENTRYPOINT), '// gen2 receiver\n');

            const interruptedUpgrade = await runCli({
                homeDir  : userHome,
                setupRoot,
                stateRoot: external,
                fake     : {
                    ...greenFake({patPath, answers: false}),
                    runtime: runtimeSpec,
                    launchd: {interruptBeforeBootstrap: true}
                }
            });

            expect(interruptedUpgrade.code).toBe(1);
            expect(JSON.parse(await fs.readFile(path.join(layout.wakeStateDir, 'setup-custody.json'), 'utf8')).installState).toBe('installing');

            const upgraded = await runCli({
                homeDir  : userHome,
                setupRoot,
                stateRoot: external,
                fake     : {...greenFake({patPath, answers: false}), runtime: runtimeSpec}
            });

            expect(upgraded.code, upgraded.stderr).toBe(0);
            expect(JSON.parse(await fs.readFile(path.join(layout.wakeStateDir, 'setup-custody.json'), 'utf8')).installState).toBe('active');
            expect(await fs.readFile(queuedFile, 'utf8')).toBe('{"id":"queued-wake-1"}\n');

            const
                launchdAfterUpgrade    = JSON.parse(await fs.readFile(launchdPath, 'utf8')),
                bootstrapsAfterUpgrade = launchdAfterUpgrade.calls.filter(c => c.args[0] === 'bootstrap').length;

            expect(bootstrapsAfterUpgrade).toBe(bootstrapsAfterRestart + 2);
            expect(launchdAfterUpgrade).toMatchObject({loaded: true, running: true, program: gen2Exec});

            // 5. Second unchanged resume -> 0 duplicate bootstraps, 1 listener, queued records intact
            const secondResume = await runCli({
                homeDir  : userHome,
                setupRoot,
                stateRoot: external,
                fake     : {...greenFake({patPath, answers: false}), runtime: runtimeSpec}
            });

            expect(secondResume.code, secondResume.stderr).toBe(0);
            expect(JSON.parse(await fs.readFile(launchdPath, 'utf8')).calls.filter(c => c.args[0] === 'bootstrap')).toHaveLength(bootstrapsAfterUpgrade);
            expect(await fs.readFile(queuedFile, 'utf8')).toBe('{"id":"queued-wake-1"}\n');
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('live Compose mount drift with absent or pending receipts blocks premature finish, and pre-custody interrupted start-wake-receiver recovers only on a clean host', async () => {
        const
            {homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            layout                                                 = hostLayout({stateRoot, homeDir}),
            disabledRecords                                        = path.join(layout.receiverlessWakeStateDir, 'records'),
            enabledRecords                                         = path.join(layout.wakeStateDir, 'records'),
            recordPath                                             = path.join(setupRoot, `${RUN_ID}.json`),
            callsPath                                              = path.join(setupRoot, 'fake-run.json'),
            composePath                                            = path.join(setupRoot, 'fake-compose.json');

        try {
            // A. Direct production Docker inspection observer (`docker ps` + `docker inspect` mounts)
            await fs.mkdir(layout.secretsDir, {recursive: true, mode: 0o700});
            await fs.mkdir(path.dirname(layout.envFile), {recursive: true, mode: 0o700});
            await fs.mkdir(disabledRecords, {recursive: true, mode: 0o700});
            await fs.mkdir(enabledRecords, {recursive: true, mode: 0o700});
            await fs.mkdir(layout.tenantFamilyRosterDir, {recursive: true, mode: 0o700});
            await fs.writeFile(
                layout.envFile,
                `NEO_MCP_AUTH_TOKEN_FILE=${layout.secretsDir}/mcp-auth-token\nNEO_FLEET_PLANE_TOKEN_FILE=${layout.secretsDir}/fleet-plane-token\nNEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${enabledRecords}\nNEO_TENANT_FAMILY_ROSTER_HOST_DIR=${layout.tenantFamilyRosterDir}\n`,
                {mode: 0o600}
            );

            let   inspectedSource = disabledRecords;
            const dockerHost      = createHost({
                fsModule: fs,
                platform: () => 'darwin',
                run     : async (command, args) => {
                    expect(command).toBe('docker');
                    if (args[0] === 'ps') {
                        return {stdout: 'cid-mc-server-1\n', stderr: ''};
                    }
                    if (args[0] === 'inspect') {
                        return {
                            stdout: JSON.stringify([{
                                Type       : 'bind',
                                Source     : inspectedSource,
                                Destination: '/app/wake-receiver-records',
                                RW         : false
                            }]),
                            stderr: ''
                        };
                    }

                    throw new Error(`Unexpected docker command: ${args.join(' ')}`);
                }
            });

            const
                consentEnabled = withConsent(createSetupRecord({runId: RUN_ID, target: {planeId: 'plane-a', dataRoot: '/srv/plane-a', endpoint: 'http://127.0.0.1:3102'}, recipeVersion: RECIPE_VERSION}), {
                    stepId     : 'desktop-wake',
                    answer     : 'enabled',
                    consentedAt: '2026-11-16T00:00:00.000Z'
                }),
                staleMountObs  = await observeRunningCompose({layout, host: dockerHost, record: consentEnabled, running: true});

            expect(staleMountObs).toMatchObject({
                present          : true,
                digest           : null,
                inputMismatch    : true,
                mountedRecordsDir: path.resolve(disabledRecords)
            });

            inspectedSource = enabledRecords;
            const matchedMountObs = await observeRunningCompose({layout, host: dockerHost, record: consentEnabled, running: true});

            expect(matchedMountObs).toMatchObject({present: true, problem: null});
            expect(matchedMountObs.digest).toBeTruthy();
            expect(await inspectRunningComposeRecordsMount(layout, dockerHost)).toMatchObject({
                ok         : true,
                present    : true,
                actualMount: path.resolve(enabledRecords)
            });

            // Clean workspace for end-to-end CLI replays
            await fs.rm(stateRoot, {recursive: true, force: true});

            // B1. Consent switch declined -> enabled with new .env on disk, running container still holding old mount, and NO compose-up receipt
            const initialDeclined = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                fake: {...greenFake({patPath, fleetPatPath}), answers: {preset: 'local-small', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'desktop-wake': 'declined'}}
            });

            expect(initialDeclined.code, initialDeclined.stderr).toBe(0);

            const
                oldEnv            = await fs.readFile(layout.envFile, 'utf8'),
                updatedEnv        = oldEnv.replace(`NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${disabledRecords}`, `NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${enabledRecords}`),
                baseRecord        = JSON.parse(await fs.readFile(recordPath, 'utf8')),
                strippedNoCompose = withConsent(
                    {...baseRecord, receipts: baseRecord.receipts.filter(entry => !['compose-up', 'start-wake-receiver'].includes(entry.effectId))},
                    {stepId: 'desktop-wake', answer: 'enabled', consentedAt: '2026-11-16T01:00:00.000Z'}
                );

            await fs.mkdir(enabledRecords, {recursive: true, mode: 0o700});
            await fs.writeFile(layout.envFile, updatedEnv, {mode: 0o600});
            await persistSetupRecord(recordPath, strippedNoCompose, createHost({now: () => Date.UTC(2026, 10, 16, 1, 0, 0)}));

            const replayNoReceipt = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                fake: greenFake({patPath, answers: false})
            });

            expect(replayNoReceipt.code, replayNoReceipt.stderr).toBe(0);
            expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(2);
            expect(JSON.parse(await fs.readFile(composePath, 'utf8')).mountedRecordsDir).toBe(path.resolve(enabledRecords));

            // B2. Pending compose-up receipt written before Docker ran while container still holds old mount -> refuses settlement and exits non-0
            await fs.writeFile(composePath, `${JSON.stringify({running: true, mountedRecordsDir: disabledRecords}, null, 2)}\n`, {mode: 0o600});
            const
                expectedComposeDigest = composeInvocationDigest({...composeContextOf(layout), envDigest: contentDigest(updatedEnv)}),
                afterReplay1Record    = JSON.parse(await fs.readFile(recordPath, 'utf8')),
                pendingComposeRecord  = withReceipt(afterReplay1Record, {
                    effectId      : 'compose-up',
                    outcome       : RECEIPT_OUTCOMES.pending,
                    inputDigest   : findReceipt(afterReplay1Record, 'compose-up').inputDigest,
                    expectedDigest: expectedComposeDigest,
                    startedAt     : '2026-11-16T01:05:00.000Z'
                });

            await persistSetupRecord(recordPath, pendingComposeRecord, createHost({now: () => Date.UTC(2026, 10, 16, 1, 5, 0)}));

            const blockedPendingCompose = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                fake: greenFake({patPath, answers: false})
            });

            expect(blockedPendingCompose.code).toBe(1);
            expect(blockedPendingCompose.stderr).toContain("'compose-up' was interrupted and is not settled");
            expect(findReceipt(JSON.parse(await fs.readFile(recordPath, 'utf8')), 'compose-up').outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);
            expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(2);

            // Positive control: once live container holds the updated mount matching env + expectedDigest, ordinary resume settles to ok
            await fs.writeFile(composePath, `${JSON.stringify({running: true, mountedRecordsDir: enabledRecords}, null, 2)}\n`, {mode: 0o600});
            const settledCompose = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                fake: greenFake({patPath, answers: false})
            });

            expect(settledCompose.code, settledCompose.stderr).toBe(0);
            expect(findReceipt(JSON.parse(await fs.readFile(recordPath, 'utf8')), 'compose-up')).toMatchObject({
                outcome  : RECEIPT_OUTCOMES.accepted,
                settledBy: 'observation'
            });

            // C. Crash after outer start-wake-receiver pending receipt BEFORE custody file exists -> clean host recovers via ordinary CLI
            const freshRecovery = await scratch();

            try {
                const
                    recLayout  = hostLayout({stateRoot: freshRecovery.stateRoot, homeDir: freshRecovery.homeDir}),
                    recRecordP = path.join(freshRecovery.setupRoot, `${RUN_ID}.json`),
                    recLaunchP = path.join(freshRecovery.setupRoot, 'fake-launchd.json'),
                    primed     = await runCli({
                        homeDir  : freshRecovery.homeDir,
                        setupRoot: freshRecovery.setupRoot,
                        stateRoot: freshRecovery.stateRoot,
                        fake     : {
                            ...greenFake({patPath: freshRecovery.patPath, fleetPatPath: freshRecovery.fleetPatPath}),
                            answers: {preset: 'local-small', 'plane-credential': freshRecovery.patPath, 'fleet-plane-token': freshRecovery.fleetPatPath, 'desktop-wake': 'declined'}
                        }
                    });

                expect(primed.code, primed.stderr).toBe(0);

                const
                    primedRec     = JSON.parse(await fs.readFile(recRecordP, 'utf8')),
                    preCustodyEnv = (await fs.readFile(recLayout.envFile, 'utf8')).replace(
                        `NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${path.join(recLayout.receiverlessWakeStateDir, 'records')}`,
                        `NEO_WAKE_RECEIVER_RECORDS_HOST_DIR=${path.join(recLayout.wakeStateDir, 'records')}`
                    );

                await fs.mkdir(path.join(recLayout.wakeStateDir, 'records'), {recursive: true, mode: 0o700});
                await fs.writeFile(recLayout.envFile, preCustodyEnv, {mode: 0o600});
                await fs.writeFile(path.join(freshRecovery.setupRoot, 'fake-compose.json'), `${JSON.stringify({
                    running          : true,
                    mountedRecordsDir: path.join(recLayout.wakeStateDir, 'records')
                }, null, 2)}\n`, {mode: 0o600});

                const pendingPreCustody = withReceipt(
                    withConsent(primedRec, {stepId: 'desktop-wake', answer: 'enabled', consentedAt: '2026-11-16T02:00:00.000Z'}),
                    {
                        effectId   : 'start-wake-receiver',
                        outcome    : RECEIPT_OUTCOMES.pending,
                        inputDigest: 'pre-custody-pending',
                        startedAt  : '2026-11-16T02:00:01.000Z'
                    }
                );

                await persistSetupRecord(recRecordP, pendingPreCustody, createHost({now: () => Date.UTC(2026, 10, 16, 2, 0, 1)}));

                // Negative control first: occupied foreign port on the same pre-custody pending state stays blocked (reconcile-required, zero bootstraps)
                const blockedConflict = await runCli({
                    homeDir  : freshRecovery.homeDir,
                    setupRoot: freshRecovery.setupRoot,
                    stateRoot: freshRecovery.stateRoot,
                    fake     : {
                        ...greenFake({patPath: freshRecovery.patPath, answers: false}),
                        foreignPorts: [3199]
                    }
                });

                expect(blockedConflict.code).toBe(1);
                expect(findReceipt(JSON.parse(await fs.readFile(recRecordP, 'utf8')), 'start-wake-receiver').outcome).toBe(RECEIPT_OUTCOMES.reconcileRequired);
                expect(JSON.parse(await fs.readFile(recLaunchP, 'utf8')).calls.filter(c => ['bootout', 'bootstrap'].includes(c.args[0]))).toEqual([]);

                // Clean host recovery: ordinary CLI installs, starts, finalizes custody, and exits 0
                const recoveredClean = await runCli({
                    homeDir  : freshRecovery.homeDir,
                    setupRoot: freshRecovery.setupRoot,
                    stateRoot: freshRecovery.stateRoot,
                    fake     : greenFake({patPath: freshRecovery.patPath, answers: false})
                });

                expect(recoveredClean.code, recoveredClean.stderr).toBe(0);
                expect(findReceipt(JSON.parse(await fs.readFile(recRecordP, 'utf8')), 'start-wake-receiver').outcome).toBe(RECEIPT_OUTCOMES.accepted);
                expect(JSON.parse(await fs.readFile(path.join(recLayout.wakeStateDir, 'setup-custody.json'), 'utf8')).installState).toBe('active');
                expect(JSON.parse(await fs.readFile(recLaunchP, 'utf8')).calls.filter(c => c.args[0] === 'bootstrap')).toHaveLength(1);
            } finally {
                await fs.rm(freshRecovery.root, {recursive: true, force: true});
            }
        } finally {
            await fs.rm(path.dirname(stateRoot), {recursive: true, force: true});
        }
    });

    test('CLI --preset and --provider-key re-apply changed consents over an accepted run while keeping untouched secret files intact and archiving replaced receipts', async () => {
        const
            {root, homeDir, setupRoot, stateRoot, patPath, fleetPatPath} = await scratch(),
            layout                                                       = hostLayout({stateRoot, homeDir}),
            recordPath                                                   = path.join(setupRoot, `${RUN_ID}.json`),
            callsPath                                                    = path.join(setupRoot, 'fake-run.json'),
            keyPath                                                      = path.join(root, 'operator', 'gemini-key');

        try {
            await fs.writeFile(keyPath, 'fixture-gemini-provider-key-value\n', {mode: 0o600});

            // 1. Complete cold run on local-small
            const first = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                fake: {...greenFake({patPath, fleetPatPath}), answers: {preset: 'local-small', 'plane-credential': patPath, 'fleet-plane-token': fleetPatPath, 'desktop-wake': 'declined'}}
            });

            expect(first.code, first.stderr).toBe(0);

            const fleetTokenBefore = await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8');

            // 2. Change preset to local-full via --preset: rewrites carrier (4096 dim), restarts Compose, keeps fleet-plane-token untouched
            const localFull = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                extra: ['--preset', 'local-full'],
                fake : {
                    ...greenFake({patPath, answers: false}),
                    observers: {
                        ...greenFake({patPath}).observers,
                        validation: {provider: {ok: true, model: 'm'}, embedding: {ok: true, dimension: 4096}}
                    }
                }
            });

            expect(localFull.code, localFull.stderr).toBe(0);
            expect(await fs.readFile(layout.envFile, 'utf8')).toContain('NEO_VECTOR_DIMENSION=4096\n');
            expect(await fs.readFile(path.join(layout.secretsDir, 'fleet-plane-token'), 'utf8')).toBe(fleetTokenBefore);
            expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(2);

            // 3. Switch to hosted via --preset hosted --provider-key <file>: writes gemini-api-key, rewrites carrier, restarts Compose
            const hosted = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                extra: ['--preset', 'hosted', '--provider-key', keyPath],
                fake : {
                    ...greenFake({patPath, answers: false}),
                    observers: {
                        ...greenFake({patPath}).observers,
                        validation: {provider: {ok: true, model: 'gemini-3.8-flash'}, embedding: {ok: true, dimension: 3072}}
                    }
                }
            });

            expect(hosted.code, hosted.stderr).toBe(0);
            expect(await fs.readFile(layout.envFile, 'utf8')).toContain('NEO_VECTOR_DIMENSION=3072\n');
            expect(await fs.readFile(layout.envFile, 'utf8')).toContain(`NEO_GEMINI_API_KEY_FILE=${layout.secretsDir}/gemini-api-key\n`);
            expect((await fs.readdir(layout.secretsDir)).sort()).toEqual(['fleet-plane-token', 'gemini-api-key', 'mcp-auth-token']);
            expect(JSON.parse(await fs.readFile(callsPath, 'utf8'))).toHaveLength(3);

            const savedRecord = JSON.parse(await fs.readFile(recordPath, 'utf8'));

            expect(savedRecord.history.map(entry => [entry.effectId, entry.reason])).toEqual([
                ['write-env',     'input-changed'],
                ['compose-up',    'input-changed'],
                ['write-secrets', 'input-changed'],
                ['write-env',     'input-changed'],
                ['compose-up',    'input-changed']
            ]);

            // 4. Inadmissible --provider-key refuses and exits 1 without mutating the record or leaking the input
            const badKey = await runCli({
                homeDir,
                setupRoot,
                stateRoot,
                extra: ['--provider-key', 'PASTED_SECRET_NOT_A_PATH'],
                fake : greenFake({patPath, answers: false})
            });

            expect(badKey.code).toBe(1);
            expect(badKey.stderr).toContain('provider-key: not the absolute path of a file; the value was not recorded');
            expect(badKey.stderr).not.toContain('PASTED_SECRET_NOT_A_PATH');
            expect(await fs.readFile(recordPath, 'utf8')).toBe(`${JSON.stringify(savedRecord, null, 2)}\n`);
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });

    test('non-fakeHost main() binds recordPath to options.setupRoot without touching default setupRoot', async () => {
        const
            {root, homeDir, setupRoot, stateRoot} = await scratch(),
            customSetupRoot                       = path.join(root, 'custom-setup-records'),
            stdoutChunks                          = [],
            stderrChunks                          = [],
            captured                              = [];

        try {
            const
                inertHost = createHost({
                    fsModule         : fs,
                    platform         : () => 'darwin',
                    uid              : () => typeof process.getuid === 'function' ? process.getuid() : 501,
                    now              : () => Date.UTC(2026, 10, 1),
                    probeWakeListener: async () => ({listening: false, wakeReceiver: false, statusCode: null, reason: 'inert'}),
                    run              : async () => { throw new Error('unexpected host command in inert test'); }
                }),
                inertObservers = {
                    placement      : async () => ({host: {complete: true, availableBytes: 64 * 1073741824, pressure: 'ok'}, guest: null, observed: {}, runningPlane: null}),
                    desktopWake    : async () => ({supported: true, action: 'install'}),
                    secretFiles    : async () => ({present: false, reason: 'not performed'}),
                    envCarrier     : async () => ({present: false, reason: 'not performed'}),
                    runningPlane   : async () => ({present: false, reason: 'not performed'}),
                    forgeConnection: async () => ({present: false, reason: 'not performed'}),
                    servedPlane    : async () => ({id: 'plane-a', dataRoot: '/srv/plane-a'}),
                    wakeReceiver   : async () => ({present: false, running: false, reason: 'not performed'}),
                    validation     : async () => ({provider: {ok: true, model: 'm'}, embedding: {ok: true, dimension: 1024}}),
                    verification   : async () => ({present: false, reason: 'not performed'}),
                    done           : async () => ({persisted: false, queryAnswered: false})
                };

            const code = await main(
                ['--json', '--setup-root', customSetupRoot, '--state-root', stateRoot, '--run-id', RUN_ID, '--plane-id', 'plane-a', '--data-root', '/srv/plane-a', '--endpoint', 'http://127.0.0.1:3102'],
                {
                    stdout        : {write: chunk => { stdoutChunks.push(chunk); }},
                    stderr        : {write: chunk => { stderrChunks.push(chunk); }},
                    env           : {HOME: homeDir},
                    isTTY         : false,
                    host          : inertHost,
                    observers     : inertObservers,
                    performEffects: async args => {
                        captured.push(args);

                        return args.record;
                    }
                }
            );

            expect(code, stderrChunks.join('')).toBe(2);
            expect(captured).toHaveLength(1);
            expect(captured[0].recordPath).toBe(path.join(path.resolve(customSetupRoot), `${RUN_ID}.json`));
            expect(JSON.parse(stdoutChunks.join('')).recordPath).toBe(captured[0].recordPath);
            await expect(fs.access(setupRoot)).rejects.toThrow();
        } finally {
            await fs.rm(root, {recursive: true, force: true});
        }
    });
});
