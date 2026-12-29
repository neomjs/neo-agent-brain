import {test, expect}  from '@playwright/test';
import {execFileSync}  from 'node:child_process';
import fs              from 'fs-extra';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    assertNoAmbientPrescribedEnvironment,
    materializeDeploymentPrescriptions,
    mergePrescribedEnvironment,
    prescribedEnvironmentKeys,
    resolveDeploymentRuntimeContext,
    writeDeploymentPrescriptionReceipt
} from '../../../../../../ai/scripts/maintenance/materializeDeploymentPrescriptions.mjs';
import {
    appendDeploymentPrescription,
    readDeploymentPrescriptions
} from '../../../../../../ai/services/memory-core/helpers/deploymentPrescriptionStore.mjs';

/**
 * End-to-end host-delivery witnesses for deployment prescriptions.
 *
 * The store, admission fold, env merge, persistent carrier, project symlink, pre-up manifest, and
 * post-health receipt are tested together here. Testing those modules only in isolation would permit
 * the exact helper-only defect this delivery path closes: specs composing an edge no production caller owns.
 *
 * No live container is started. The optional effect witness uses `docker compose config`, which
 * evaluates the real production Compose interpolation without contacting the Docker daemon.
 */

const
    repoRoot     = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..'),
    CLI          = path.join(repoRoot, 'ai/scripts/maintenance/materializeDeploymentPrescriptions.mjs'),
    COMPOSE_FILE = path.join(repoRoot, 'deploy/cloud/docker-compose.yml'),
    KNOB         = 'container-memory-ceiling',
    LEAF         = 'deploy.chroma.memoryCeilingBytes',
    ENV_KEY      = 'NEO_CHROMA_MEMORY_LIMIT',
    KB_KNOB      = 'kb-server-heap-ceiling',
    KB_LEAF      = 'deploy.kbServer.heapCeilingMb',
    KB_ENV_KEY   = 'NEO_KB_SERVER_HEAP_MB',
    MC_KNOB      = 'mc-server-heap-ceiling',
    MC_LEAF      = 'deploy.mcServer.heapCeilingMb',
    MC_ENV_KEY   = 'NEO_MC_SERVER_HEAP_MB',
    MIB          = 1024 * 1024,
    LIVE_BYTES   = 8 * 1024 ** 3,
    PRESCRIBED   = 12 * 1024 ** 3,
    SECOND_VALUE = 14 * 1024 ** 3,
    DEPLOYED_SHA = 'a'.repeat(40),
    RUN_ID       = '11111111-1111-4111-8111-111111111111';

let workRoot;

test.beforeEach(async () => {
    workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-prescription-materialize-'))
});

test.afterEach(async () => {
    await fs.remove(workRoot)
});

/**
 * @summary Builds the temp paths one materialization cycle owns.
 * @param {String} [name]
 * @returns {Object}
 */
function pathsFor(name = 'default') {
    const root = path.join(workRoot, name);

    return {
        root,
        ledgerPath    : path.join(root, 'prescriptions.jsonl'),
        envPath       : path.join(root, 'active.env'),
        statePath     : path.join(root, 'materialized-state.json'),
        receiptPath   : path.join(root, 'last-delivery-receipt.json'),
        projectEnvPath: path.join(root, 'project', '.env')
    }
}

/**
 * @summary Creates one valid semantic prescription for the registry's deployed container knob.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function semanticPrescription(overrides = {}) {
    return {
        prescriptionId          : 'P:first',
        supersedesPrescriptionId: null,
        knob                    : KNOB,
        targetIdentity          : {kind: 'compose-service', id: 'chroma'},
        values                  : {[LEAF]: PRESCRIBED},
        validatedAgainst        : {
            context   : {'runtime.chroma.liveMemoryLimitBytes': LIVE_BYTES},
            observedAt: 1_000
        },
        ...overrides
    }
}

/**
 * @summary Supplies the measured live limit used by valid materialization controls.
 * @returns {Promise<Object>}
 */
async function liveContext() {
    return {'runtime.chroma.liveMemoryLimitBytes': LIVE_BYTES}
}

/**
 * @summary Reports whether the daemon-free Compose config evaluator is installed.
 * @returns {Boolean}
 */
function composeConfigAvailable() {
    try {
        execFileSync('docker', ['compose', 'version'], {stdio: 'ignore'});
        return true
    } catch {
        return false
    }
}

/**
 * @summary Evaluates the production Compose config as JSON with an optional env file.
 * @param {String|null} envFilePath
 * @returns {Object}
 */
function resolvedComposeConfig(envFilePath) {
    const args = ['compose', '-f', COMPOSE_FILE];

    envFilePath && args.push('--env-file', envFilePath);
    args.push('config', '--format', 'json');

    return JSON.parse(execFileSync('docker', args, {
        cwd     : repoRoot,
        encoding: 'utf8',
        stdio   : ['ignore', 'pipe', 'ignore']
    }))
}

/**
 * @summary Resolves the real Chroma memory field through production Compose interpolation.
 * @param {String|null} envFilePath
 * @returns {String|null}
 */
function resolvedChromaMemory(envFilePath) {
    return resolvedComposeConfig(envFilePath)?.services?.chroma?.deploy?.resources?.limits?.memory ?? null
}

/**
 * @summary Flattens a Compose service `command` (array or string) to searchable text.
 * @param {Object} config
 * @param {String} serviceKey
 * @returns {String}
 */
function resolvedServiceCommand(config, serviceKey) {
    const command = config?.services?.[serviceKey]?.command;

    return Array.isArray(command) ? command.join(' ') : (typeof command === 'string' ? command : '')
}

test.describe('registry-owned env merge', () => {
    test('preserves unrelated bytes and operator overrides while replacing every stale occurrence of active keys', () => {
        const existing = [
            '# operator comment\r\n',
            'TOKEN="s==x"\r\n',
            `${ENV_KEY}=8g\r\n`,
            `${MC_ENV_KEY}=1280\r\n`,
            'UNOWNED=1\n',
            // This is an actuator-local knob with no deployment service; the materializer must not
            // claim or erase it merely because the shared registry has an env binding.
            'NEO_MC_GENERATE_MINI_SUMMARY_TIMEOUT_MS=12345\n',
            `${ENV_KEY}=10g\n`
        ].join('');

        const merged = mergePrescribedEnvironment(existing, `${ENV_KEY}=${PRESCRIBED}\n`);

        expect(prescribedEnvironmentKeys()).toEqual(new Set([ENV_KEY, KB_ENV_KEY, MC_ENV_KEY]));
        expect(merged).toBe(
            '# operator comment\r\n' +
            'TOKEN="s==x"\r\n' +
            `${MC_ENV_KEY}=1280\r\n` +
            'UNOWNED=1\n' +
            'NEO_MC_GENERATE_MINI_SUMMARY_TIMEOUT_MS=12345\n' +
            `${ENV_KEY}=${PRESCRIBED}\n`
        )
    });

    test('preserves assignment-like lines inside quoted values, including escaped quotes', () => {
        const literal = [
            "# ignored='\n",
            "export EXAMPLE: 'operator\\'s example\r\n",
            `${ENV_KEY}=11g'\r\n`,
            'OTHER="a \\"quoted\\" value\n',
            `export ${ENV_KEY}: 9g" # tail\n`,
            'PLAIN=unquoted "text\n\n'
        ].join('');

        expect(mergePrescribedEnvironment(literal + ENV_KEY + '=8g', `${ENV_KEY}=${PRESCRIBED}\n`))
            .toBe(`${literal}${ENV_KEY}=${PRESCRIBED}\n`);
        expect(mergePrescribedEnvironment(literal + `${ENV_KEY}=${PRESCRIBED}`, '', undefined, {[ENV_KEY]: String(PRESCRIBED)}))
            .toBe(literal)
    });

    test('removes whole replaced statements with either delimiter and keeps adjacent assignments', () => {
        const input = `export ${ENV_KEY} : 'old\nvalue'\r\n${ENV_KEY}:11g\nKEEP="v" ${ENV_KEY}="9g" NEXT=ok`;

        expect(mergePrescribedEnvironment(input, `${ENV_KEY}=${PRESCRIBED}\n`))
            .toBe(`KEEP="v" NEXT=ok\n${ENV_KEY}=${PRESCRIBED}\n`);
        // Without an active prescription or prior ledger ownership, operator-authored forms survive verbatim.
        expect(mergePrescribedEnvironment(input, '')).toBe(input)
    });

    test('keeps the line ending of a surviving assignment when the last replaced one is removed', () => {
        const input = `DOC="one" ${ENV_KEY}="9g" ${ENV_KEY}: 11g\r\nNEXT=two\n`;

        expect(mergePrescribedEnvironment(input, `${ENV_KEY}=${PRESCRIBED}\n`))
            .toBe(`DOC="one"\r\nNEXT=two\n${ENV_KEY}=${PRESCRIBED}\n`)
    });

    test('keeps operator overrides byte-for-byte on empty active set and removes only exact retired ledger lines', () => {
        const operatorEnv = `KEEP=1\n${ENV_KEY}=12g\n${KB_ENV_KEY}=1024\n${MC_ENV_KEY}=1280\n# tail`;

        expect(mergePrescribedEnvironment(operatorEnv, '')).toBe(operatorEnv);

        // Exact previously-delivered line retires; operator-authored and operator-edited lines survive.
        const withDelivered = [
            'KEEP=1\n',
            `${ENV_KEY}=${PRESCRIBED}\n`,
            `${KB_ENV_KEY}=1024\n`,
            `${MC_ENV_KEY}=1280 # operator pinned\n`,
            '# tail'
        ].join('');

        expect(mergePrescribedEnvironment(
            withDelivered,
            '',
            undefined,
            {[ENV_KEY]: String(PRESCRIBED), [KB_ENV_KEY]: '1152', [MC_ENV_KEY]: '1280'}
        )).toBe(
            'KEEP=1\n' +
            `${KB_ENV_KEY}=1024\n` +
            `${MC_ENV_KEY}=1280 # operator pinned\n` +
            '# tail'
        )
    })
});

test.describe('persistent carrier and authority gates', () => {
    test('refuses unterminated quotes without disclosing values or replacing files', async () => {
        for (const linked of [false, true]) {
            const paths = pathsFor(linked ? 'linked' : 'regular'),
                  input = `KEEP='private fixture\n${ENV_KEY}=11g\n`;

            await fs.ensureDir(path.dirname(paths.projectEnvPath));
            await fs.writeFile(linked ? paths.envPath : paths.projectEnvPath, input);
            if (linked) await fs.symlink(paths.envPath, paths.projectEnvPath);

            await expect(materializeDeploymentPrescriptions({...paths, adoptExistingEnv: true}))
                .rejects.toThrow(/^Unterminated quoted value in deployment environment$/);
            expect((await fs.lstat(paths.projectEnvPath)).isSymbolicLink()).toBe(linked);
            expect(await fs.readFile(paths.projectEnvPath, 'utf8')).toBe(input);
            expect(await fs.pathExists(paths.envPath)).toBe(linked);
            expect(await fs.pathExists(paths.statePath)).toBe(false)
        }
    });

    test('explicitly adopts a regular project .env, preserves operator overrides, and installs the durable symlink', async () => {
        const paths = pathsFor('adopt');

        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.writeFile(paths.projectEnvPath, `TOKEN=keep-me\n${ENV_KEY}=operator-old\n${MC_ENV_KEY}=1280\n`);

        const result = await materializeDeploymentPrescriptions({...paths, adoptExistingEnv: true});

        expect(result.status).toBe('materialized');
        expect(result.activeCount).toBe(0);
        expect(await fs.readFile(paths.envPath, 'utf8')).toBe(`TOKEN=keep-me\n${ENV_KEY}=operator-old\n${MC_ENV_KEY}=1280\n`);
        expect((await fs.lstat(paths.projectEnvPath)).isSymbolicLink()).toBe(true);
        expect(await fs.realpath(paths.projectEnvPath)).toBe(await fs.realpath(paths.envPath));
        expect(await fs.readJson(`${paths.envPath}.delivered.json`)).toEqual({
            schemaVersion: 1,
            recordType   : 'deployment-prescription-delivered',
            delivered    : {}
        });

        const state = await fs.readJson(paths.statePath);

        expect(state.activePrescriptions).toEqual([]);
        expect(state.materializedDigest).toMatch(/^[0-9a-f]{64}$/)
    });

    test('retires previously ledger-delivered lines across runs while keeping operator overrides and operator edits intact', async () => {
        const paths = pathsFor('retire-vs-operator');

        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.writeFile(paths.projectEnvPath, `TOKEN=keep\n${MC_ENV_KEY}=1280\n`);

        await appendDeploymentPrescription({
            ledgerPath  : paths.ledgerPath,
            prescription: {
                prescriptionId          : 'P:kb-1',
                supersedesPrescriptionId: null,
                knob                    : KB_KNOB,
                targetIdentity          : {kind: 'compose-service', id: 'kb-server'},
                values                  : {[KB_LEAF]: 1152},
                validatedAgainst        : {
                    context   : {
                        'runtime.kb-server.liveMemoryLimitBytes' : 1536 * MIB,
                        'runtime.kb-server.declaredHeapCeilingMb': 768
                    },
                    observedAt: 1_000
                }
            },
            now: 1_500
        });

        await materializeDeploymentPrescriptions({
            ...paths,
            adoptExistingEnv: true,
            resolveContext  : async () => ({
                'runtime.kb-server.liveMemoryLimitBytes' : 1536 * MIB,
                'runtime.kb-server.declaredHeapCeilingMb': 768
            })
        });

        expect(await fs.readFile(paths.envPath, 'utf8'))
            .toBe(`TOKEN=keep\n${MC_ENV_KEY}=1280\n${KB_ENV_KEY}=1152\n`);
        expect(await fs.readJson(`${paths.envPath}.delivered.json`)).toEqual({
            schemaVersion: 1,
            recordType   : 'deployment-prescription-delivered',
            delivered    : {[KB_ENV_KEY]: '1152'}
        });

        // Second run with empty ledger retires the ledger-delivered KB line while keeping operator MC intact.
        await fs.remove(paths.ledgerPath);
        await materializeDeploymentPrescriptions({...paths});

        expect(await fs.readFile(paths.envPath, 'utf8')).toBe(`TOKEN=keep\n${MC_ENV_KEY}=1280\n`);
        expect(await fs.readJson(`${paths.envPath}.delivered.json`)).toEqual({
            schemaVersion: 1,
            recordType   : 'deployment-prescription-delivered',
            delivered    : {}
        });

        // If the operator edits a previously-delivered key before retirement, the operator edit survives.
        const edited = pathsFor('operator-edited-delivered');

        await fs.ensureDir(path.dirname(edited.projectEnvPath));
        await fs.writeFile(edited.projectEnvPath, `TOKEN=keep\n`);
        await appendDeploymentPrescription({
            ledgerPath  : edited.ledgerPath,
            prescription: semanticPrescription(),
            now         : 2_000
        });
        await materializeDeploymentPrescriptions({...edited, adoptExistingEnv: true, resolveContext: liveContext});
        await fs.writeFile(edited.envPath, `TOKEN=keep\n${ENV_KEY}=10g\n`);
        await fs.remove(edited.ledgerPath);
        await materializeDeploymentPrescriptions({...edited});

        expect(await fs.readFile(edited.envPath, 'utf8')).toBe(`TOKEN=keep\n${ENV_KEY}=10g\n`)
    });

    test('a malformed delivered-ownership sidecar fails closed before mutating the carrier or state', async () => {
        for (const [name, payload] of [
            ['bad-json', '{not json'],
            ['bad-schema', JSON.stringify({schemaVersion: 99, recordType: 'deployment-prescription-delivered', delivered: {}})],
            ['bad-type', JSON.stringify({schemaVersion: 1, recordType: 'other', delivered: {}})],
            ['bad-delivered', JSON.stringify({schemaVersion: 1, recordType: 'deployment-prescription-delivered', delivered: []})],
            ['bad-entry', JSON.stringify({schemaVersion: 1, recordType: 'deployment-prescription-delivered', delivered: {[KB_ENV_KEY]: '1152\nINJECT=1'}})]
        ]) {
            const paths = pathsFor(`malformed-sidecar-${name}`);

            await fs.ensureDir(paths.root);
            await fs.writeFile(paths.envPath, 'KEEP=untouched\n');
            await fs.writeFile(`${paths.envPath}.delivered.json`, payload);
            await fs.ensureDir(path.dirname(paths.projectEnvPath));
            await fs.symlink(paths.envPath, paths.projectEnvPath);

            await expect(materializeDeploymentPrescriptions(paths), name).rejects.toThrow(/delivered ownership sidecar/);
            expect(await fs.readFile(paths.envPath, 'utf8'), name).toBe('KEEP=untouched\n');
            expect(await fs.pathExists(paths.statePath), name).toBe(false)
        }
    });

    test('a regular project .env refuses without explicit adoption and remains untouched', async () => {
        const paths = pathsFor('refuse-adopt');

        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.writeFile(paths.projectEnvPath, 'TOKEN=untouched\n');

        await expect(materializeDeploymentPrescriptions(paths)).rejects.toThrow('--adopt-existing-env');
        expect(await fs.readFile(paths.projectEnvPath, 'utf8')).toBe('TOKEN=untouched\n');
        expect(await fs.pathExists(paths.envPath)).toBe(false);
        expect(await fs.pathExists(paths.statePath)).toBe(false)
    });

    test('adoption restores a last-moment operator update instead of overwriting it', async () => {
        const paths = pathsFor('adopt-race');

        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.writeFile(paths.projectEnvPath, 'TOKEN=observed\n');
        await fs.writeFile(paths.envPath, 'TOKEN=observed\n');

        let raced = false;

        const racingFs = new Proxy(fs, {
            get(target, property) {
                if (property === 'rename') {
                    return async (source, destination) => {
                        if (!raced && source === paths.projectEnvPath && destination.endsWith('.captured')) {
                            raced = true;
                            await fs.writeFile(paths.projectEnvPath, 'TOKEN=operator-new\n')
                        }

                        return fs.rename(source, destination)
                    }
                }

                const value = target[property];

                return typeof value === 'function' ? value.bind(target) : value
            }
        });

        await expect(materializeDeploymentPrescriptions({
            ...paths,
            adoptExistingEnv: true,
            fsModule        : racingFs
        })).rejects.toThrow('changed during materialization; restored without replacement');

        expect(raced).toBe(true);
        expect((await fs.lstat(paths.projectEnvPath)).isFile()).toBe(true);
        expect(await fs.readFile(paths.projectEnvPath, 'utf8')).toBe('TOKEN=operator-new\n');
        expect(await fs.readFile(paths.envPath, 'utf8')).toBe('TOKEN=observed\n');
        expect(await fs.pathExists(paths.statePath)).toBe(false)
    });

    test('an exported deployment-owned key refuses before changing the carrier (chroma, kb-server, mc-server)', async () => {
        for (const [key, value] of [[ENV_KEY, '13g'], [KB_ENV_KEY, '1152'], [MC_ENV_KEY, '1280']]) {
            expect(() => assertNoAmbientPrescribedEnvironment({[key]: value}))
                .toThrow(`must be unset before materialization: ${key}`);

            const paths = pathsFor(`ambient-${key}`);

            await fs.ensureDir(paths.root);
            await fs.writeFile(paths.envPath, 'KEEP=previous\n');
            await fs.ensureDir(path.dirname(paths.projectEnvPath));
            await fs.symlink(paths.envPath, paths.projectEnvPath);

            await expect(materializeDeploymentPrescriptions({
                ...paths,
                ambientEnvironment: {[key]: value}
            })).rejects.toThrow(`must be unset before materialization: ${key}`);

            expect(await fs.readFile(paths.envPath, 'utf8')).toBe('KEEP=previous\n');
            expect(await fs.pathExists(paths.statePath)).toBe(false)
        }
    });

    test('a tampered sink record aborts before changing the existing carrier or manifest', async () => {
        const paths = pathsFor('tampered');

        await fs.ensureDir(paths.root);
        await fs.writeFile(paths.envPath, 'KEEP=previous\n');
        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.symlink(paths.envPath, paths.projectEnvPath);

        await appendDeploymentPrescription({
            ledgerPath  : paths.ledgerPath,
            prescription: semanticPrescription(),
            now         : 2_000
        });

        const [record] = await readDeploymentPrescriptions(paths.ledgerPath);

        delete record.producerPrincipal;
        await fs.writeFile(paths.ledgerPath, `${JSON.stringify(record)}\n`);

        await expect(materializeDeploymentPrescriptions(paths)).rejects.toThrow('producer principal');
        expect(await fs.readFile(paths.envPath, 'utf8')).toBe('KEEP=previous\n');
        expect(await fs.pathExists(paths.statePath)).toBe(false)
    });

    test('fresh runtime context prevents an old raise from becoming a lowering instruction', async () => {
        const paths = pathsFor('runtime-moved');

        await fs.ensureDir(paths.root);
        await fs.writeFile(paths.envPath, 'KEEP=previous\n');
        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.symlink(paths.envPath, paths.projectEnvPath);
        await appendDeploymentPrescription({
            ledgerPath  : paths.ledgerPath,
            prescription: semanticPrescription(),
            now         : 2_000
        });

        await expect(materializeDeploymentPrescriptions({
            ...paths,
            resolveContext: async () => ({
                'runtime.chroma.liveMemoryLimitBytes': SECOND_VALUE
            })
        })).rejects.toThrow('current runtime revalidation');

        expect(await fs.readFile(paths.envPath, 'utf8')).toBe('KEEP=previous\n');
        expect(await fs.pathExists(paths.statePath)).toBe(false)
    });

    test('an already-applied ceiling remains idempotently deployable', async () => {
        const paths = pathsFor('already-applied');

        await appendDeploymentPrescription({
            ledgerPath  : paths.ledgerPath,
            prescription: semanticPrescription(),
            now         : 2_000
        });

        const result = await materializeDeploymentPrescriptions({
            ...paths,
            resolveContext: async () => ({
                'runtime.chroma.liveMemoryLimitBytes': PRESCRIBED
            })
        });

        expect(result.status).toBe('materialized');
        expect(result.activeCount).toBe(1);
        expect(await fs.readFile(paths.envPath, 'utf8')).toBe(`${ENV_KEY}=${PRESCRIBED}\n`)
    });

    test('AC-4: an already-applied heap ceiling remains idempotently deployable and refuses when container memory shrinks', async () => {
        for (const {knob, serviceKey, leaf, envKey, limitMb, raisedMb, shrunkMb} of [
            {knob: KB_KNOB, serviceKey: 'kb-server', leaf: KB_LEAF, envKey: KB_ENV_KEY, limitMb: 1536, raisedMb: 1152, shrunkMb: 1400},
            {knob: MC_KNOB, serviceKey: 'mc-server', leaf: MC_LEAF, envKey: MC_ENV_KEY, limitMb: 2048, raisedMb: 1280, shrunkMb: 1700}
        ]) {
            const paths = pathsFor(`already-applied-${serviceKey}`);

            await appendDeploymentPrescription({
                ledgerPath  : paths.ledgerPath,
                prescription: {
                    prescriptionId          : `P:${serviceKey}-raise`,
                    supersedesPrescriptionId: null,
                    knob,
                    targetIdentity          : {kind: 'compose-service', id: serviceKey},
                    values                  : {[leaf]: raisedMb},
                    validatedAgainst        : {
                        context   : {
                            [`runtime.${serviceKey}.liveMemoryLimitBytes`] : limitMb * MIB,
                            [`runtime.${serviceKey}.declaredHeapCeilingMb`]: 768
                        },
                        observedAt: 1_000
                    }
                },
                now: 2_000
            });

            // After create, the live container now declares `raisedMb`: redeploying succeeds idempotently.
            const redeployed = await materializeDeploymentPrescriptions({
                ...paths,
                resolveContext: async () => ({
                    [`runtime.${serviceKey}.liveMemoryLimitBytes`] : limitMb * MIB,
                    [`runtime.${serviceKey}.declaredHeapCeilingMb`]: raisedMb
                })
            });

            expect(redeployed.status).toBe('materialized');
            expect(redeployed.activeCount).toBe(1);
            expect(await fs.readFile(paths.envPath, 'utf8')).toBe(`${envKey}=${raisedMb}\n`);

            // If the container memory limit shrinks below (raisedMb + nonHeapMb), redeploy refuses fail-closed.
            await expect(materializeDeploymentPrescriptions({
                ...paths,
                resolveContext: async () => ({
                    [`runtime.${serviceKey}.liveMemoryLimitBytes`] : shrunkMb * MIB,
                    [`runtime.${serviceKey}.declaredHeapCeilingMb`]: raisedMb
                })
            })).rejects.toThrow('current runtime revalidation')
        }
    });

    test('the production resolver inspects both HostConfig.Memory and Config.Cmd for kb-server and mc-server heap knobs', async () => {
        for (const {knob, serviceKey, limitBytes, cmd} of [
            {
                knob      : KB_KNOB,
                serviceKey: 'kb-server',
                limitBytes: 1536 * MIB,
                cmd       : ['sh', '-c', 'node --max-old-space-size=768 "$SERVER_ENTRYPOINT"']
            },
            {
                knob      : MC_KNOB,
                serviceKey: 'mc-server',
                limitBytes: 2048 * MIB,
                cmd       : ['sh', '-c', 'if [ -f "$o" ]; then node --max-old-space-size=768 "$S"; else node --max-old-space-size=768 "$S"; fi']
            }
        ]) {
            const calls   = [],
                  context = await resolveDeploymentRuntimeContext({
                      knob,
                      targetIdentity: {kind: 'compose-service', id: serviceKey}
                  }, {
                      composeProject: 'plane-a',
                      execFileImpl  : async (command, args) => {
                          calls.push({command, args});

                          return args[0] === 'ps'
                              ? {stdout: `${serviceKey}-123\n`}
                              : {stdout: `${JSON.stringify(limitBytes)}\n${JSON.stringify(cmd)}\n`}
                      }
                  });

            expect(context).toEqual({
                [`runtime.${serviceKey}.liveMemoryLimitBytes`] : limitBytes,
                [`runtime.${serviceKey}.declaredHeapCeilingMb`]: 768
            });
            expect(calls).toEqual([
                {
                    command: 'docker',
                    args   : [
                        'ps', '-a',
                        '--filter', 'label=com.docker.compose.project=plane-a',
                        '--filter', `label=com.docker.compose.service=${serviceKey}`,
                        '--format', '{{.ID}}'
                    ]
                },
                {
                    command: 'docker',
                    args   : ['inspect', `${serviceKey}-123`, '--format', '{{json .HostConfig.Memory}}\n{{json .Config.Cmd}}']
                }
            ])
        }

        // Fail-closed refusals: missing/multiple containers, unlimited limit, undeclared, diverging branches, zero heap.
        for (const [label, psOut, inspectOut] of [
            ['missing-container', '', ''],
            ['ambiguous-containers', 'c1\nc2\n', ''],
            ['unlimited-memory', 'c1\n', `0\n${JSON.stringify(['node', '--max-old-space-size=768', 'index.mjs'])}\n`],
            ['undeclared-heap', 'c1\n', `${1536 * MIB}\n${JSON.stringify(['node', 'index.mjs'])}\n`],
            ['diverging-branches', 'c1\n', `${2048 * MIB}\n${JSON.stringify(['sh', '-c', 'node --max-old-space-size=768 a; node --max-old-space-size=1024 b'])}\n`],
            ['zero-heap', 'c1\n', `${1536 * MIB}\n${JSON.stringify(['node', '--max-old-space-size=0', 'index.mjs'])}\n`],
            ['malformed-inspect', 'c1\n', 'only-one-line\n']
        ]) {
            await expect(resolveDeploymentRuntimeContext({
                knob          : MC_KNOB,
                targetIdentity: {kind: 'compose-service', id: 'mc-server'}
            }, {
                composeProject: 'plane-a',
                execFileImpl  : async (_cmd, args) => ({stdout: args[0] === 'ps' ? psOut : inspectOut})
            }), label).rejects.toThrow()
        }
    });

    test('the production resolver binds Docker reads to exact project and service labels', async () => {
        const calls   = [],
              context = await resolveDeploymentRuntimeContext(semanticPrescription(), {
                  composeProject: 'plane-a',
                  execFileImpl  : async (command, args) => {
                      calls.push({command, args});

                      return args[0] === 'ps'
                          ? {stdout: 'container-123\n'}
                          : {stdout: `${LIVE_BYTES}\n`}
                  }
              });

        expect(context).toEqual({'runtime.chroma.liveMemoryLimitBytes': LIVE_BYTES});
        expect(calls).toEqual([
            {
                command: 'docker',
                args   : [
                    'ps', '-a',
                    '--filter', 'label=com.docker.compose.project=plane-a',
                    '--filter', 'label=com.docker.compose.service=chroma',
                    '--format', '{{.ID}}'
                ]
            },
            {
                command: 'docker',
                args   : ['inspect', 'container-123', '--format', '{{.HostConfig.Memory}}']
            }
        ])
    })
});

test.describe('operator append through exact delivery receipt', () => {
    test('the real CLI appends, materialization snapshots it, and later ledger movement cannot inflate the receipt', async () => {
        const paths = pathsFor('delivery');

        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.writeFile(paths.projectEnvPath, `TOKEN=preserved\n${ENV_KEY}=8g\n`);

        const stdout = execFileSync(process.execPath, [
            CLI,
            'append',
            '--ledger', paths.ledgerPath,
            '--id', 'P:first',
            '--knob', KNOB,
            '--target', 'chroma',
            '--values', JSON.stringify({[LEAF]: PRESCRIBED}),
            '--context', JSON.stringify({'runtime.chroma.liveMemoryLimitBytes': LIVE_BYTES}),
            '--observed-at', '1000'
        ], {encoding: 'utf8'});

        expect(JSON.parse(stdout)).toMatchObject({status: 'appended', prescriptionId: 'P:first', sequence: 1});

        await materializeDeploymentPrescriptions({
            ...paths,
            deploymentRunId : RUN_ID,
            adoptExistingEnv: true,
            resolveContext  : liveContext,
            now             : () => 2_000
        });

        expect(await fs.readFile(paths.envPath, 'utf8'))
            .toBe(`TOKEN=preserved\n${ENV_KEY}=${PRESCRIBED}\n`);

        // A newer record arrives while Compose is building. The receipt must describe the env snapshot
        // that actually preceded `up`, not re-fold this now-newer ledger after health succeeds.
        const successor = await appendDeploymentPrescription({
            ledgerPath  : paths.ledgerPath,
            prescription: semanticPrescription({
                prescriptionId          : 'P:second',
                supersedesPrescriptionId: 'P:first',
                values                  : {[LEAF]: SECOND_VALUE},
                validatedAgainst        : {
                    context   : {'runtime.chroma.liveMemoryLimitBytes': LIVE_BYTES},
                    observedAt: 2_000
                }
            }),
            now: 2_500
        });

        expect(successor.appended).toBe(true);

        const receipt = await writeDeploymentPrescriptionReceipt({
            envPath         : paths.envPath,
            statePath       : paths.statePath,
            receiptPath     : paths.receiptPath,
            deploymentRunId : RUN_ID,
            deployedRevision: DEPLOYED_SHA,
            now             : () => 3_000
        });

        expect(receipt.status).toBe('delivered');
        expect(receipt.deploymentRunId).toBe(RUN_ID);
        expect(receipt.deployedRevision).toBe(DEPLOYED_SHA);
        expect(receipt.activePrescriptions).toEqual([{
            prescriptionId: 'P:first',
            sequence      : 1,
            knob          : KNOB,
            targetIdentity: {kind: 'compose-service', id: 'chroma'}
        }]);

        const durableReceipt = await fs.readJson(paths.receiptPath);

        expect(durableReceipt.activePrescriptions).toEqual(receipt.activePrescriptions);

        await fs.appendFile(paths.envPath, 'CHANGED_AFTER_MATERIALIZE=1\n');

        await expect(writeDeploymentPrescriptionReceipt({
            envPath         : paths.envPath,
            statePath       : paths.statePath,
            receiptPath     : path.join(paths.root, 'false-receipt.json'),
            deploymentRunId : RUN_ID,
            deployedRevision: DEPLOYED_SHA
        })).rejects.toThrow('changed after materialization');
        expect(await fs.pathExists(path.join(paths.root, 'false-receipt.json'))).toBe(false)
    });

    test('a different deployment run cannot receipt another run snapshot', async () => {
        const paths = pathsFor('run-binding');

        await materializeDeploymentPrescriptions({
            ...paths,
            deploymentRunId : RUN_ID,
            adoptExistingEnv: true
        });

        await expect(writeDeploymentPrescriptionReceipt({
            envPath         : paths.envPath,
            statePath       : paths.statePath,
            receiptPath     : paths.receiptPath,
            deploymentRunId : '22222222-2222-4222-8222-222222222222',
            deployedRevision: DEPLOYED_SHA
        })).rejects.toThrow('materialization state is malformed');

        expect(await fs.pathExists(paths.receiptPath)).toBe(false)
    });

    test('the host-produced carrier changes the real Compose container limit; retiring a delivered key restores the default while keeping operator overrides', async () => {
        test.skip(!composeConfigAvailable(), 'docker compose CLI unavailable');

        const active  = pathsFor('compose-active'),
              empty   = pathsFor('compose-empty'),
              literal = `HELP='Sample override:\n${ENV_KEY}=11g'\n`;

        for (const paths of [active, empty]) {
            await fs.ensureDir(path.dirname(paths.projectEnvPath));
            await fs.writeFile(paths.projectEnvPath, `${literal}${ENV_KEY}: 10g\n`);
            expect(resolvedChromaMemory(paths.projectEnvPath)).toBe(String(10 * 1024 ** 3))
        }

        await appendDeploymentPrescription({
            ledgerPath  : active.ledgerPath,
            prescription: semanticPrescription(),
            now         : 2_000
        });
        await materializeDeploymentPrescriptions({...active, adoptExistingEnv: true, resolveContext: liveContext});
        await materializeDeploymentPrescriptions({...empty, adoptExistingEnv: true});

        // Unadopted operator override in `empty` survives verbatim; active prescription replaces it in `active`.
        expect(await fs.readFile(empty.envPath, 'utf8')).toBe(`${literal}${ENV_KEY}: 10g\n`);
        expect(await fs.readFile(active.envPath, 'utf8')).toBe(`${literal}${ENV_KEY}=${PRESCRIBED}\n`);

        const baseline = resolvedChromaMemory(null);

        expect(baseline, 'the control must differ from the probe').not.toBe(String(PRESCRIBED));
        expect(resolvedChromaMemory(active.envPath), 'store -> admission -> carrier -> production Compose')
            .toBe(String(PRESCRIBED));
        expect(resolvedChromaMemory(empty.envPath), 'operator override stays intact without an active prescription')
            .toBe(String(10 * 1024 ** 3));

        // Retiring the active ledger prescription removes the ledger-delivered line and returns Compose to default.
        await fs.remove(active.ledgerPath);
        await materializeDeploymentPrescriptions({...active});

        expect(await fs.readFile(active.envPath, 'utf8')).toBe(literal);
        expect(resolvedChromaMemory(active.envPath), 'retired ledger delivery returns to the production default')
            .toBe(baseline)
    });

    test('AC-1: materializing kb-server-heap-ceiling raises kb-server in Compose while keeping operator NEO_MC_SERVER_HEAP_MB across both mc-server branches', async () => {
        test.skip(!composeConfigAvailable(), 'docker compose CLI unavailable');

        const paths = pathsFor('compose-heap-ceilings');

        await fs.ensureDir(path.dirname(paths.projectEnvPath));
        await fs.writeFile(paths.projectEnvPath, `# operator settings\n${MC_ENV_KEY}=1280\n`);

        const baselineConfig = resolvedComposeConfig(null);

        expect(resolvedServiceCommand(baselineConfig, 'kb-server')).toContain('--max-old-space-size=768');
        expect(resolvedServiceCommand(baselineConfig, 'mc-server').match(/--max-old-space-size=768/g)).toHaveLength(2);

        await appendDeploymentPrescription({
            ledgerPath  : paths.ledgerPath,
            prescription: {
                prescriptionId          : 'P:kb-heap-1152',
                supersedesPrescriptionId: null,
                knob                    : KB_KNOB,
                targetIdentity          : {kind: 'compose-service', id: 'kb-server'},
                values                  : {[KB_LEAF]: 1152},
                validatedAgainst        : {
                    context   : {
                        'runtime.kb-server.liveMemoryLimitBytes' : 1536 * MIB,
                        'runtime.kb-server.declaredHeapCeilingMb': 768
                    },
                    observedAt: 1_000
                }
            },
            now: 2_000
        });

        await materializeDeploymentPrescriptions({
            ...paths,
            adoptExistingEnv: true,
            resolveContext  : async () => ({
                'runtime.kb-server.liveMemoryLimitBytes' : 1536 * MIB,
                'runtime.kb-server.declaredHeapCeilingMb': 768
            })
        });

        expect(await fs.readFile(paths.envPath, 'utf8'))
            .toBe(`# operator settings\n${MC_ENV_KEY}=1280\n${KB_ENV_KEY}=1152\n`);

        const renderedConfig = resolvedComposeConfig(paths.envPath),
              kbCommand      = resolvedServiceCommand(renderedConfig, 'kb-server'),
              mcCommand      = resolvedServiceCommand(renderedConfig, 'mc-server');

        expect(kbCommand).toContain('--max-old-space-size=1152');
        expect(kbCommand).not.toContain('--max-old-space-size=768');
        expect(mcCommand.match(/--max-old-space-size=1280/g)).toHaveLength(2);
        expect(mcCommand).not.toContain('--max-old-space-size=768');

        // Retiring the KB prescription restores KB's default while leaving operator MC=1280 untouched.
        await fs.remove(paths.ledgerPath);
        await materializeDeploymentPrescriptions({...paths});

        const retiredConfig = resolvedComposeConfig(paths.envPath);

        expect(resolvedServiceCommand(retiredConfig, 'kb-server')).toContain('--max-old-space-size=768');
        expect(resolvedServiceCommand(retiredConfig, 'mc-server').match(/--max-old-space-size=1280/g)).toHaveLength(2)
    })
});
