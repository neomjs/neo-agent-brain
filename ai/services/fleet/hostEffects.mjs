/**
 * @module ai/services/fleet/hostEffects
 * @summary The first run's host effects and the bootstrap record's one writer (bootstrap-record decision§2.2, §2.6).
 * Every effect names an executable local handler — the plane env carrier, the secret files (mode 0600),
 * `docker compose up`, the plane's forge registration — or an explicit operator action; nothing is skipped silently. `applyEffect` writes
 * a `pending` receipt before a handler runs and an `accepted` one after it returned, so a run interrupted
 * in between leaves exactly the trace a resume must not replay: it becomes `reconcile-required` and is
 * settled only by a fresh matching observation (`settleReceipt`), never by running the handler again.
 *
 * The CLI (`ai/scripts/setup/firstRun.mjs`) and the vessel's main process call this module; the cockpit
 * page projects the record and never writes it. Everything the host offers — the filesystem, the command
 * runner, the clock — is injected through `createHost`, so every arm runs against a fake host.
 */

import {execFile}                            from 'node:child_process';
import fsPromises                            from 'node:fs/promises';
import net                                   from 'node:net';
import os                                    from 'node:os';
import path                                  from 'node:path';
import {promisify}                           from 'node:util';
import {writeFileAtomic}                     from '../shared/atomicFileWrite.mjs';
import {normalizeAmbientPath, setupToolDirs} from './ambientPath.mjs';
import {ANY_FORGE_NAME, forgeProviderName}   from './forgeProviders.mjs';
import {
    observePrimaryStoreVolume,
    PRIMARY_STORE_VOLUME_NAME,
    PRIMARY_VOLUME_STATE
} from './primaryStoreVolume.mjs';
import {
    RECEIPT_OUTCOMES,
    RETIRE_REASONS,
    archiveReplacedReceipt,
    contentDigest,
    findReceipt,
    serializeSetupRecord,
    withConsent,
    withReceipt,
    withVerification
} from './setupRunRecord.mjs';
import {
    DESKTOP_WAKE_CHOICES,
    WAKE_RECEIVER_LABEL,
    prepareWakeRecordsDir,
    probeWakeReceiverHttp,
    reconcileWakeReceiverService
} from './wakeReceiverSetup.mjs';

const execFileAsync = promisify(execFile);

/**
 * The v2 recipe effects, in recipe order. `verify` has no handler here: it is performed through the served plane
 * by `verifyEffect.mjs`, which persists its sub-step receipts through {@link recordVerification}.
 * @type {Object}
 */
export const EFFECT_IDS = Object.freeze({
    writeEnv         : 'write-env',
    writeSecrets     : 'write-secrets',
    composeUp        : 'compose-up',
    registerForge    : 'register-forge',
    startWakeReceiver: 'start-wake-receiver',
    verify           : 'verify'
});

const
    // the compose service whose volume holds the plane's Fleet data root, and the plane-local CLI inside it
    FORGE_SERVICE = 'fleet-server',
    FORGE_CLI     = 'ai/scripts/fleet/forgeConnections.mjs';

/**
 * @summary Runs the plane's forge-connection CLI where its registry lives: inside the compose project's Fleet
 * service, against the data root that service mounts, never a host checkout's own config. Answers the CLI's
 * JSON. A refused mutation exits 1 with its JSON, which is still an answer; a command that prints none failed.
 * @param {Object}   context `{project, cwd, envFile, composeFiles, profiles}`, the compose context `compose-up` used.
 * @param {String[]} args    The CLI's arguments.
 * @param {Object}   host    From {@link createHost}.
 * @returns {Promise<Object>}
 */
export async function runForgeConnections({project, cwd, envFile, composeFiles, profiles = []}, args, host) {
    const command = ['compose', '-p', project, '--env-file', envFile, ...composeFiles.flatMap(file => ['-f', file]), ...profiles.flatMap(profile => ['--profile', profile]), 'exec', '-T', FORGE_SERVICE, 'node', FORGE_CLI, ...args];

    let stdout;

    try {
        ({stdout} = await host.run('docker', command, {cwd}));
    } catch (error) {
        stdout = error?.stdout;

        if (!stdout) {
            throw new Error(`the plane's connection registry did not answer: ${error?.message ?? error} — a new run asks again`);
        }
    }

    try {
        return JSON.parse(stdout);
    } catch {
        throw new Error('the plane\'s connection registry answered no JSON — a new run asks again');
    }
}

/**
 * @summary The CLI's `status` answer when it is the canonical one, or a throw with the reason it is not. A refusal
 * or an envelope without the store state, the declaration and the binding is no evidence about the plane's
 * configuration: read as a no-PAT plane or an empty registry it would be an invented fact, so its reason surfaces
 * instead and the row reads unknown.
 * @param {Object} answer
 * @returns {Object}
 */
function canonicalForgeStatus(answer) {
    if (answer?.ok === false) {
        throw new Error(`the plane's connection registry refused 'status': ${answer.reason ?? answer.refused ?? 'no reason given'} — a new run asks again`);
    }

    if (answer?.ok !== true || !['absent', 'ok', 'corrupt'].includes(answer.state) || !Object.hasOwn(answer, 'declared') || !Object.hasOwn(answer, 'binding')) {
        throw new Error('the plane\'s connection registry answered an incomplete status — a new run asks again');
    }

    return answer;
}

/**
 * @summary Reads the plane's registry `status` through {@link runForgeConnections}, admitting only its canonical
 * answer ({@link canonicalForgeStatus}).
 * @param {Object} context `{project, cwd, envFile, composeFiles, profiles}`
 * @param {Object} host
 * @returns {Promise<Object>}
 */
export async function readForgeStatus(context, host) {
    return canonicalForgeStatus(await runForgeConnections(context, ['status'], host));
}

/**
 * @summary What a forge-connection `status` answer means for the plane's owners, as an effect observation: the
 * declared endpoint bound to its forge is present (its digest names the binding); anything else is not, with the
 * reason in the row's words, naming the forge as a stranger reads it ({@link forgeProviderName}). A store that
 * cannot be used, a tombstone or another forge's binding is a reason no run can fix, and the register effect
 * refuses it with the same words. An answer that is not the canonical `status` throws its own reason.
 * @param {Object} status The CLI's `status` answer.
 * @returns {{present: Boolean, digest?: String, problem?: null, reason?: String}}
 */
export function forgeObservation(status) {
    const {binding, declared} = canonicalForgeStatus(status);

    if (declared && binding?.authProvider === declared.authProvider) {
        return {present: true, digest: contentDigest(`${declared.authProvider} ${declared.endpoint} ${binding.connectionId}`), problem: null};
    }

    return {present: false, reason: forgeRefusal(status) ?? (status.state === 'absent'
        ? `the plane's ${forgeProviderName(declared.authProvider)} connection is not registered yet`
        : `nothing binds ${declared.endpoint} yet`)};
}

/**
 * @summary Why the plane's forge connection cannot be registered by a run, or `null` when a run can do it. Every
 * reason ends with the way out, or says that only a fresh plane is one.
 * @param {Object} status The CLI's `status` answer.
 * @returns {String|null}
 */
function forgeRefusal(status) {
    const {binding, declared, declaredReason, reason, state, tombstoned} = status ?? {};

    if (!declared) {
        return declaredReason ?? `the plane declares no ${ANY_FORGE_NAME} PAT, so no seat can be owned on it — choose a profile that admits one`;
    }

    if (state === 'corrupt') {
        return `the plane's connection registry cannot be used, and is never replaced: ${reason} — only a fresh plane recovers it`;
    }

    if (tombstoned) {
        return `${declared.endpoint} was detached from the plane, and never binds again — only a fresh plane recovers it`;
    }

    return binding && binding.authProvider !== declared.authProvider
        ? `${declared.endpoint} is bound to a ${forgeProviderName(binding.authProvider)} connection, not ${forgeProviderName(declared.authProvider)} — only a fresh plane recovers it`
        : null;
}

/**
 * @summary Why a run cannot accept this `status` for the declaration it set out to register: a reason no run can
 * fix ({@link forgeRefusal}), or a plane that now declares another provider or endpoint, whose binding must never
 * be accepted under this request's input digest. `null` when the status speaks for the request's own declaration.
 * @param {Object} declared The request's `{authProvider, endpoint}`.
 * @param {Object} status   A canonical `status` answer.
 * @returns {String|null}
 */
function declarationRefusal(declared, status) {
    return forgeRefusal(status) ?? (declared?.endpoint !== status.declared.endpoint || declared?.authProvider !== status.declared.authProvider
        ? `the plane now declares ${forgeProviderName(status.declared.authProvider)} at ${status.declared.endpoint}: a new run registers it`
        : null);
}

/**
 * @summary One mutation of the plane's registry, through its CLI; a refusal throws its reason.
 * @param {Object}   context
 * @param {String[]} args
 * @param {Object}   host
 * @returns {Promise<Object>}
 */
async function mutateForgeConnections(context, args, host) {
    const answer = await runForgeConnections(context, args, host);

    if (answer?.ok !== true) {
        throw new Error(`the plane refused '${args[0]}': ${answer?.reason ?? 'no reason given'} — a new run reads the registry first`);
    }

    return answer;
}

/**
 * Owner-only: the mode of every file this module writes — the env carrier holds tokens, the secret files
 * are tokens.
 * @type {Number}
 */
export const SECRET_FILE_MODE = 0o600;

const PRIVATE_DIR_MODE = 0o700;

/** @private */
function assertAbsoluteRosterDir(rosterDir) {
    if (typeof rosterDir !== 'string' || rosterDir.length === 0 || rosterDir.includes('\0') || !path.isAbsolute(rosterDir)) {
        throw new Error(`hostEffects: tenantFamilyRosterDir '${rosterDir}' must be an absolute path.`);
    }
}

/** @private */
async function safeLstat(fsModule, targetPath) {
    return typeof fsModule.lstat === 'function' ? fsModule.lstat(targetPath) : fsModule.stat(targetPath);
}

/** @private */
function expectedHostUid(host) {
    return typeof host?.uid === 'function' ? host.uid() : (typeof process.getuid === 'function' ? process.getuid() : null);
}

/** @private */
function sameOptionalUid(stat, expectedUid) {
    return expectedUid === null || expectedUid === undefined || stat?.uid === undefined || stat.uid === expectedUid;
}

/**
 * @summary Inspects the host tenant-family-roster directory without mutating it, verifying existence,
 * non-symlink directory type, host ownership, and owner-private `0700` permissions.
 * @param {String} rosterDir Absolute host directory path.
 * @param {Object} host
 * @returns {Promise<{ok: Boolean, rosterDir: String, reason: String|null}>}
 */
export async function inspectTenantFamilyRosterDir(rosterDir, host) {
    assertAbsoluteRosterDir(rosterDir);

    const
        fsModule = host.fsModule,
        hostUid  = expectedHostUid(host);
    let stat;

    try {
        stat = await safeLstat(fsModule, rosterDir);
    } catch (error) {
        return error?.code === 'ENOENT'
            ? {ok: false, rosterDir, reason: `${rosterDir} does not exist`}
            : {ok: false, rosterDir, reason: `${rosterDir} cannot be inspected (${error.message})`};
    }

    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
        return {ok: false, rosterDir, reason: `refusing symbolic link for tenant family roster directory at ${rosterDir}`};
    }

    if (typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
        return {ok: false, rosterDir, reason: `tenant family roster path at ${rosterDir} is not a directory`};
    }

    if (!sameOptionalUid(stat, hostUid)) {
        return {ok: false, rosterDir, reason: `tenant family roster directory at ${rosterDir} is owned by UID ${stat.uid}, expected ${hostUid}`};
    }

    if (typeof stat.mode === 'number' && (stat.mode & 0o077) !== 0) {
        return {ok: false, rosterDir, reason: `tenant family roster directory at ${rosterDir} is accessible beyond its owner`};
    }

    return {ok: true, rosterDir, reason: null};
}

/**
 * @summary Prepares the owner-private (`0700`) host directory bound into `/app/tenant-family-roster`
 * before `compose-up`, refusing symlinks, non-directories, and foreign ownership while preserving
 * any existing `tenant-family-roster.json` untouched.
 * @param {String} rosterDir Absolute host directory path.
 * @param {Object} host
 * @returns {Promise<{rosterDir: String, created: Boolean}>}
 */
export async function prepareTenantFamilyRosterDir(rosterDir, host) {
    assertAbsoluteRosterDir(rosterDir);

    const
        fsModule = host.fsModule,
        hostUid  = expectedHostUid(host);
    let stat    = null,
        created = false;

    try {
        stat = await safeLstat(fsModule, rosterDir);

        if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
            throw new Error(`hostEffects: refusing symbolic link for tenant family roster directory at ${rosterDir}.`);
        }

        if (typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
            throw new Error(`hostEffects: '${rosterDir}' exists and is not a directory.`);
        }

        if (!sameOptionalUid(stat, hostUid)) {
            throw new Error(`hostEffects: refusing foreign ownership on '${rosterDir}' (uid ${stat.uid}, expected ${hostUid}).`);
        }
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            throw error;
        }

        await fsModule.mkdir(rosterDir, {recursive: true, mode: PRIVATE_DIR_MODE});
        created = true;
    }

    if (!created && typeof stat?.mode === 'number' && (stat.mode & 0o077) !== 0 && typeof fsModule.chmod === 'function') {
        await fsModule.chmod(rosterDir, PRIVATE_DIR_MODE);
    }

    return {rosterDir, created};
}

const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * @summary Renders env entries as the carrier's `KEY=value` lines, sorted by key. Keys must be env names;
 * a value with a line break is refused (it would become a second assignment).
 * @param {Object} entries
 * @returns {String}
 */
export function renderEnvFile(entries) {
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
        throw new Error('renderEnvFile: entries must be an object of env names to values.');
    }

    return Object.keys(entries).sort().map(key => {
        const value = entries[key];

        if (!ENV_KEY_PATTERN.test(key)) {
            throw new Error(`renderEnvFile: '${key}' is not an env name.`);
        }

        if (typeof value !== 'string' || /[\r\n]/.test(value)) {
            throw new Error(`renderEnvFile: the value of '${key}' must be a single-line string.`);
        }

        return `${key}=${value}\n`;
    }).join('');
}

/**
 * @summary Sets env entries in a carrier its operator writes by hand and leaves every other line as it is:
 * an entry replaces its key's first line, drops that key's later lines, and is appended when absent.
 * @param {String} text The carrier's current content.
 * @param {Object} entries Env names to single-line values, checked as {@link renderEnvFile} checks them.
 * @returns {String}
 */
export function patchEnvFile(text, entries) {
    const rendered = new Map(renderEnvFile(entries).split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line]));
    const lines    = text.split('\n'), out = [];

    if (lines.at(-1) === '') lines.pop();

    for (const line of lines) {
        const key = line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1];

        if (!rendered.has(key)) {
            out.push(line);
        } else if (rendered.get(key) !== null) {
            out.push(rendered.get(key));
            rendered.set(key, null);
        }
    }

    return [...out, ...[...rendered.values()].filter(Boolean)].map(line => `${line}\n`).join('');
}

/**
 * @summary The identity of one application of an effect: the digest of its full input. The same effect
 * applied again with the same input is a resume and never re-runs; a different input is a new application.
 * @param {*} input
 * @returns {String}
 */
export function effectInputDigest(input) {
    return contentDigest(JSON.stringify(input ?? null));
}

/**
 * @summary Computes the consent-rendered input key recorded on an effect receipt.
 * @param {String} effectId
 * @param {*}      input
 * @param {Object} [effects=hostEffectHandlers]
 * @returns {String}
 */
export function effectInputKey(effectId, input, effects = hostEffectHandlers) {
    return effects[effectId]?.key ? effects[effectId].key(input) : effectInputDigest(input);
}

/**
 * @summary Writes one file owner-only (`0600`) and atomically, creating its directory owner-only.
 * @param {String} filePath Absolute path.
 * @param {String} content
 * @param {Object} host
 * @returns {Promise<String>} The content digest.
 */
export async function writeOwnerOnly(filePath, content, host) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
        throw new Error(`hostEffects: '${filePath}' is not an absolute path.`);
    }

    await host.fsModule.mkdir(path.dirname(filePath), {recursive: true, mode: 0o700});
    await writeFileAtomic(filePath, content, {mode: SECRET_FILE_MODE, fsModule: host.fsModule});

    return contentDigest(content);
}

/**
 * @summary Builds the canonical `docker compose ... up -d --wait` argument vector from compose context input.
 * @param {Object} input
 * @returns {String[]}
 */
export function composeInvocationArgs(input) {
    const {project, cwd, envFile, composeFiles} = input ?? {};

    if (!project || !cwd || !envFile || !Array.isArray(composeFiles) || composeFiles.length === 0) {
        throw new Error('compose-up: input needs project, cwd, envFile and composeFiles.');
    }

    return ['compose', '-p', project, '--env-file', envFile, ...composeFiles.flatMap(file => ['-f', file]), ...(input.profiles ?? []).flatMap(profile => ['--profile', profile]), 'up', '-d', '--wait'];
}

/**
 * @summary Computes the deterministic digest of a compose invocation plus the bound env carrier digest when supplied.
 * @param {Object} input
 * @returns {String}
 */
export function composeInvocationDigest(input) {
    const args = composeInvocationArgs(input);

    return input?.envDigest
        ? contentDigest(`${args.join(' ')}\n${input.envDigest}`)
        : contentDigest(args.join(' '));
}

/**
 * The v1 handlers. Each is `{id, describe(input), handler(input, host) | null}`; a `null` handler is an
 * operator action by construction (`applyEffect` records the instruction and touches nothing). An effect
 * whose result is one file its input fully determines also declares `expects(input)`: the digest of the
 * content its handler writes, so an interrupted application can be matched against what the host shows.
 * @type {Object}
 */
export const hostEffectHandlers = Object.freeze({
    [EFFECT_IDS.writeEnv]: Object.freeze({
        id      : EFFECT_IDS.writeEnv,
        describe: input => `write the plane's env carrier at ${input?.path}`,
        expects : input => contentDigest(renderEnvFile(input?.entries)),
        /**
         * @param {Object} input `{path, entries, recordsStateDir?, tenantFamilyRosterDir?}` — the carrier path, env entries, and optional bound host directories (`0700`).
         * @param {Object} host
         * @returns {Promise<{digest: String, references: String[]}>}
         */
        async handler(input, host) {
            const rendered   = renderEnvFile(input.entries);
            let   references = [input.path];

            if (input.recordsStateDir) {
                const prepared = await prepareWakeRecordsDir(input.recordsStateDir, host);

                references = [...references, prepared.recordsDir];
            }

            if (input.tenantFamilyRosterDir) {
                const prepared = await prepareTenantFamilyRosterDir(input.tenantFamilyRosterDir, host);

                references = [...references, prepared.rosterDir];
            }

            const digest = await writeOwnerOnly(input.path, rendered, host);

            return {digest, references};
        }
    }),
    [EFFECT_IDS.writeSecrets]: Object.freeze({
        id      : EFFECT_IDS.writeSecrets,
        describe: input => `write ${Array.isArray(input?.files) ? input.files.length : 0} secret file(s), owner-only`,
        key     : input => effectInputDigest({
            files  : (input?.files ?? []).map(file => file?.path).sort(),
            sources: {
                planeCredential: input?.sources?.planeCredential ?? null,
                providerKey    : input?.sources?.providerKey ?? null
            }
        }),
        /**
         * @param {Object} input `{files: [{path, content}], sources?: {planeCredential: String|null, providerKey: String|null}}`
         * @param {Object} host
         * @returns {Promise<{digest: String, references: String[]}>}
         */
        async handler(input, host) {
            if (!Array.isArray(input?.files) || input.files.length === 0) {
                throw new Error('write-secrets: input.files must name at least one file.');
            }

            const digests = [];

            for (const file of input.files) {
                if (typeof file?.content !== 'string' || file.content.length === 0) {
                    throw new Error(`write-secrets: '${file?.path}' has no content.`);
                }

                digests.push(await writeOwnerOnly(file.path, file.content, host));
            }

            return {digest: contentDigest(digests.join('\n')), references: input.files.map(file => file.path)};
        }
    }),
    [EFFECT_IDS.composeUp]: Object.freeze({
        id      : EFFECT_IDS.composeUp,
        describe: input => `docker compose -p ${input?.project} up -d --wait`,
        expects : input => composeInvocationDigest(input),
        /**
         * First-run-only Compose channel: confirms via read-only Docker volume metadata that the
         * project has no existing Memory Core primary store before invoking `docker compose up`,
         * unless this setup run's record already proves it passed that check and dispatched
         * `compose-up` for the same project (for example a failed first start whose health check
         * aborted after Compose created the volume, an interrupted first start settled via
         * {@link settleReceipt}, or an `envMutated` re-apply). Ownership is persisted onto the
         * `pending` receipt before Compose runs so failed, interrupted, and accepted runs all read
         * the same line. A foreign existing volume or an unmeasurable Docker state always fails
         * closed so plane mutations never bypass the activation-gated deploy pipeline.
         * @param {Object} input `{project, cwd, envFile, composeFiles, envDigest?}` — the compose project, checkout, env carrier, files in order, and optional env content digest.
         * @param {Object} host
         * @param {Object} [context]
         * @param {Boolean}  [context.ownedComposeVolume=false] Whether this setup run already owns a prior `compose-up` attempt for `input.project`.
         * @param {Function} [context.own] Persists pre-mutation ownership references onto the `pending` receipt before mutating the host.
         * @returns {Promise<{digest: String, references: String[]}>}
         */
        async handler(input, host, context = {}) {
            const
                args        = composeInvocationArgs(input),
                composeRef  = `compose:${input.project}`,
                ownedVolume = context?.ownedComposeVolume === true,
                volume      = await observePrimaryStoreVolume({
                    composeProject: input.project,
                    execFileFn    : (command, cmdArgs, options) => host.run(command, cmdArgs, {...options, cwd: input.cwd})
                });

            if (volume.state === PRIMARY_VOLUME_STATE.UNKNOWN) {
                throw new Error(
                    `compose-up: refused because primary-store volume absence for compose project '${input.project}' could not be proven (${volume.reason ?? 'unknown'}).`
                );
            }

            if (volume.state === PRIMARY_VOLUME_STATE.PRESENT && !ownedVolume) {
                throw new Error(
                    `compose-up: refused because compose project '${input.project}' already has primary-store volume '${volume.volumeName ?? PRIMARY_STORE_VOLUME_NAME}'. First-run setup cannot mutate an existing plane; use the activation-gated deploy pipeline.`
                );
            }

            await context.own?.([composeRef]);
            await host.run('docker', args, {cwd: input.cwd});

            return {digest: composeInvocationDigest(input), references: [composeRef]};
        }
    }),
    [EFFECT_IDS.registerForge]: Object.freeze({
        id      : EFFECT_IDS.registerForge,
        describe: input => input?.declared
            ? `register the plane's ${forgeProviderName(input.declared.authProvider)} connection at ${input.declared.endpoint}`
            : `register the plane's ${ANY_FORGE_NAME} connection`,
        /**
         * Observe first: an endpoint already bound to the declared forge is adopted as it is. Otherwise an absent
         * store is initialized and the endpoint registered, and a fresh read must show the binding. Neither
         * mutation is replayed: both refuse a repeat, so a resumed run observes instead. Both reads are fenced to
         * the request's own declaration ({@link declarationRefusal}): a plane that changed its declaration between
         * them refuses, so another forge's binding is never accepted under this input digest.
         * @param {Object} input The compose context plus `{declared, declaredReason}`, from the plane's own `status`.
         * @param {Object} host
         * @returns {Promise<{digest: String, references: String[]}>}
         */
        async handler(input, host) {
            const {declared} = input ?? {};

            let status  = await readForgeStatus(input, host),
                refusal = declarationRefusal(declared, status);

            if (refusal) {
                throw new Error(refusal);
            }

            if (!status.binding) {
                if (status.state === 'absent') {
                    await mutateForgeConnections(input, ['init', '--apply'], host);
                }

                await mutateForgeConnections(input, ['register', '--provider', declared.authProvider, '--endpoint', declared.endpoint, '--apply'], host);

                status  = await readForgeStatus(input, host);
                refusal = declarationRefusal(declared, status);

                if (refusal) {
                    throw new Error(refusal);
                }
            }

            const observed = forgeObservation(status);

            if (!observed.present) {
                throw new Error(`the registration did not show in the plane's registry: ${observed.reason}${forgeRefusal(status) ? '' : ' — a new run reads it again'}`);
            }

            return {digest: observed.digest, references: [`forge-connection:${status.binding.connectionId}`]};
        }
    }),
    [EFFECT_IDS.startWakeReceiver]: Object.freeze({
        id      : EFFECT_IDS.startWakeReceiver,
        describe: input => `install, upgrade, or adopt LaunchAgent ${WAKE_RECEIVER_LABEL} at ${input?.plistPath ?? '<default>'}`,
        /**
         * @param {Object} input
         * @param {Object} host
         * @returns {Promise<{digest: String, references: String[], action: String}>}
         */
        handler(input, host) {
            return reconcileWakeReceiverService(input, host);
        }
    })
});

/**
 * @summary The host the effects run against. Production defaults; a spec injects a fake filesystem, a
 * recording command runner, platform/UID probes, listener probe, and a fixed clock.
 * @param {Object} [options]
 * @param {Object}   [options.fsModule=node:fs/promises]
 * @param {Object}   [options.env=process.env] The environment the default runner hands to a command.
 * @param {String}   [options.homeDir=os.homedir()] Where that runner also looks for the setup's tools ({@link setupToolDirs}).
 * @param {Function} [options.run] `(command, args, {cwd}) → Promise<{stdout, stderr}>`
 * @param {Function} [options.now=Date.now]
 * @param {Function} [options.platform]
 * @param {Function} [options.uid]
 * @param {Function} [options.probeWakeListener]
 * @returns {{fsModule: Object, run: Function, now: Function, platform: Function, uid: Function, probeWakeListener: Function}}
 */
export function createHost({
    fsModule = fsPromises,
    env = process.env,
    homeDir = os.homedir(),
    run = (command, args, options) => execFileAsync(command, args, {
        ...options,
        encoding: 'utf8',
        env     : {...env, PATH: normalizeAmbientPath(env.PATH ?? '', setupToolDirs(homeDir))}
    }),
    now = Date.now,
    platform = () => process.platform,
    uid = () => (typeof process.getuid === 'function' ? process.getuid() : null),
    probeWakeListener = probeWakeReceiverHttp,
    wakeReadinessAttempts = null,
    wakeReadinessDelayMs = null
} = {}) {
    return {
        fsModule,
        run,
        now,
        platform,
        uid,
        probeWakeListener,
        ...(Number.isInteger(wakeReadinessAttempts) ? {wakeReadinessAttempts} : {}),
        ...(Number.isInteger(wakeReadinessDelayMs) ? {wakeReadinessDelayMs} : {})
    };
}

/**
 * @summary The record's one writer: owner-only, atomic, under the setup root.
 * @param {String} recordPath
 * @param {Object} record
 * @param {Object} host
 * @returns {Promise<void>}
 */
export async function persistSetupRecord(recordPath, record, host) {
    await writeOwnerOnly(recordPath, serializeSetupRecord(record), host);
}

/**
 * @summary Whether this setup run already passed the primary-store absence check and invoked
 * `docker compose up` for `project` under the current target binding — either on a prior accepted
 * attempt (such as before an `envMutated` re-apply) or on a failed first start whose health check
 * failed after Compose created the volume. Receipts from a foreign-volume refusal carry no
 * `compose:<project>` reference, and `retireCurrentProof` (`target-changed` / `recipe-version-changed`)
 * history entries never grant ownership to a rebound target.
 * @param {Object|null} record
 * @param {String}      project
 * @returns {Boolean}
 */
function composeRunOwnsProjectVolume(record, project) {
    if (!record || typeof project !== 'string' || project.length === 0) {
        return false;
    }

    const
        expectedRef = `compose:${project}`,
        owns        = receipt => Boolean(
            receipt &&
            receipt.effectId === EFFECT_IDS.composeUp &&
            [RECEIPT_OUTCOMES.accepted, RECEIPT_OUTCOMES.failed].includes(receipt.outcome) &&
            Array.isArray(receipt.references) &&
            receipt.references.includes(expectedRef)
        );

    if (owns(findReceipt(record, EFFECT_IDS.composeUp))) {
        return true;
    }

    if (Array.isArray(record.history)) {
        for (let i = record.history.length - 1; i >= 0; i--) {
            const entry = record.history[i];

            if ([RETIRE_REASONS.targetChanged, RETIRE_REASONS.versionChanged, RETIRE_REASONS.operator].includes(entry?.reason)) {
                break;
            }

            if (entry?.effectId === EFFECT_IDS.composeUp &&
                [RETIRE_REASONS.inputChanged, RETIRE_REASONS.reapplied].includes(entry.reason) &&
                owns(entry.receipt)) {
                return true;
            }
        }
    }

    return false;
}

/**
 * @summary Applies one effect under the replay guard. Returns the receipt the record now holds and the
 * record itself (a fresh object; the input record is never mutated):
 *
 * - an `accepted` receipt for the same input is returned as is — the effect never re-runs on a resume;
 * - a `pending` receipt (a run that was interrupted between the handler and its receipt) becomes
 *   `reconcile-required`; the handler is NOT called; `settleReceipt` is the only way forward;
 * - a `reconcile-required` receipt stays so, untouched;
 * - a `failed` receipt, or an `accepted` one for a different input, is a new application;
 * - an effect without a handler records an `operator-action` receipt with the instruction and touches nothing.
 * @param {Object} options
 * @param {String} options.effectId
 * @param {*}      options.input
 * @param {Object} options.record
 * @param {String} options.recordPath
 * @param {Object} options.host From {@link createHost}.
 * @param {Object}  [options.effects=hostEffectHandlers]
 * @param {Boolean} [options.reapplyAccepted=false] Allow re-running when live observation proved an accepted result gone or unhealthy.
 * @param {Boolean} [options.allowReconcileRecovery=false] Allow an explicitly corroborated idempotent effect to recover past `pending`/`reconcile-required`.
 * @returns {Promise<{record: Object, receipt: Object, applied: Boolean}>} `applied` is true only when the handler ran now.
 */
export async function applyEffect({
    effectId,
    input,
    record,
    recordPath,
    host,
    effects = hostEffectHandlers,
    reapplyAccepted = false,
    allowReconcileRecovery = false
}) {
    const effect = effects[effectId];

    if (!effect) {
        throw new Error(`applyEffect: unknown effect '${effectId}'.`);
    }

    const
        inputDigest = effectInputDigest(input),
        inputKey    = effectInputKey(effectId, input, effects),
        existing    = findReceipt(record, effectId),
        stamp       = () => new Date(host.now()).toISOString();

    if (existing) {
        if (existing.outcome === RECEIPT_OUTCOMES.accepted && existing.inputDigest === inputDigest && (existing.inputKey ?? inputKey) === inputKey && !reapplyAccepted) {
            return {record, receipt: existing, applied: false};
        }

        if (existing.outcome === RECEIPT_OUTCOMES.pending && !allowReconcileRecovery) {
            const receipt = reconcileRequiredReceipt(existing, host), next = withReceipt(record, receipt);

            await persistSetupRecord(recordPath, next, host);

            return {record: next, receipt, applied: false};
        }

        if (existing.outcome === RECEIPT_OUTCOMES.reconcileRequired && !allowReconcileRecovery) {
            return {record, receipt: existing, applied: false};
        }
    }

    const
        replaced       = Boolean(existing && (
            existing.outcome === RECEIPT_OUTCOMES.accepted ||
            existing.outcome === RECEIPT_OUTCOMES.operatorAction ||
            existing.inputDigest !== inputDigest ||
            (existing.inputKey ?? null) !== inputKey
        )),
        replacedReason = existing && (existing.inputDigest !== inputDigest || (existing.inputKey ?? null) !== inputKey)
            ? RETIRE_REASONS.inputChanged
            : RETIRE_REASONS.reapplied,
        baseRecord     = replaced
            ? archiveReplacedReceipt(record, existing, {reason: replacedReason, retiredAt: stamp()})
            : record;

    if (!effect.handler) {
        const receipt = {
            effectId,
            outcome    : RECEIPT_OUTCOMES.operatorAction,
            inputDigest,
            inputKey,
            recordedAt : stamp(),
            instruction: effect.describe(input)
        }, next = withReceipt(baseRecord, receipt);

        await persistSetupRecord(recordPath, next, host);

        return {record: next, receipt, applied: false};
    }

    const
        expected           = expectedContent(effect, input),
        ownedComposeVolume = effectId === EFFECT_IDS.composeUp && composeRunOwnsProjectVolume(record, input?.project);
    let next = withReceipt(baseRecord, {effectId, outcome: RECEIPT_OUTCOMES.pending, inputDigest, inputKey, startedAt: stamp(), ...expected});

    await persistSetupRecord(recordPath, next, host);

    let receipt;

    try {
        const result = await effect.handler(input, host, {
            ownedComposeVolume,
            // Persist ownership on disk before the effect mutates, so an interrupted run still knows what it created.
            own: async references => {
                next = withReceipt(next, {...findReceipt(next, effectId), references});
                await persistSetupRecord(recordPath, next, host);
            }
        });

        receipt = {
            effectId,
            outcome   : RECEIPT_OUTCOMES.accepted,
            inputDigest,
            inputKey,
            acceptedAt: stamp(),
            digest    : result.digest,
            references: result.references
        };
    } catch (error) {
        const ownedReferences = findReceipt(next, effectId)?.references;

        receipt = {
            effectId,
            outcome : RECEIPT_OUTCOMES.failed,
            inputDigest,
            inputKey,
            failedAt: stamp(),
            reason  : error?.message ?? String(error),
            ...(Array.isArray(ownedReferences) && ownedReferences.length > 0 ? {references: ownedReferences} : {}),
            ...expected
        };
    }

    next = withReceipt(next, receipt);
    await persistSetupRecord(recordPath, next, host);

    return {record: next, receipt, applied: receipt.outcome === RECEIPT_OUTCOMES.accepted};
}

/**
 * @summary What a `pending` receipt records beside its input: the digest of the content the handler is
 * about to write, for an effect that declares it. An input the effect cannot render records nothing —
 * the handler then fails on the same input and the receipt says why.
 * @param {Object} effect
 * @param {*}      input
 * @returns {{expectedDigest: String}|{}}
 */
function expectedContent(effect, input) {
    try {
        return effect.expects ? {expectedDigest: effect.expects(input)} : {};
    } catch {
        return {};
    }
}

/**
 * @summary The receipt an interrupted effect carries from the moment a resume finds it `pending`: the
 * handler may have run before its receipt was written, so it is never run again — a fresh matching
 * observation settles it (bootstrap-record decision§3).
 * @param {Object} existing The `pending` receipt.
 * @param {Object} host
 * @returns {Object}
 */
function reconcileRequiredReceipt(existing, host) {
    return {
        ...existing,
        outcome            : RECEIPT_OUTCOMES.reconcileRequired,
        reconcileRequiredAt: new Date(host.now()).toISOString(),
        reason             : 'a pending receipt was found on resume: the effect may have run before its receipt was written; a fresh matching observation settles it'
    };
}

/**
 * @summary Settles an interrupted effect — a `pending` receipt found on resume, or one already marked
 * `reconcile-required` — with a fresh observation of its result for the bound target. Only an observation
 * that reads `ok` AND matches the target settles it to `accepted` (`settledBy: 'observation'`). Anything
 * else performs the one transition a resume owes and nothing more: a `pending` receipt becomes
 * `reconcile-required` (persisted; the handler never re-runs), a `reconcile-required` one stays as it is,
 * and the answer says why (bootstrap-record decision§2.6, §3).
 * @param {Object} options
 * @param {String} options.effectId
 * @param {Object} options.observation `{status, matchesTarget, observedAt, digest, reason}` from the step's observer.
 * @param {Object} options.record
 * @param {String} options.recordPath
 * @param {Object} options.host
 * @returns {Promise<{record: Object, receipt: Object, settled: Boolean, reason: String|null}>}
 */
export async function settleReceipt({effectId, observation, record, recordPath, host}) {
    const existing = findReceipt(record, effectId);

    if (!existing || ![RECEIPT_OUTCOMES.pending, RECEIPT_OUTCOMES.reconcileRequired].includes(existing.outcome)) {
        throw new Error(`settleReceipt: '${effectId}' holds no pending or reconcile-required receipt.`);
    }

    if (observation?.status !== 'ok' || observation.matchesTarget !== true) {
        const reason = observation?.reason ?? 'the observation did not read ok for the bound target';

        if (existing.outcome !== RECEIPT_OUTCOMES.pending) {
            return {record, receipt: existing, settled: false, reason};
        }

        const receipt = reconcileRequiredReceipt(existing, host), next = withReceipt(record, receipt);

        await persistSetupRecord(recordPath, next, host);

        return {record: next, receipt, settled: false, reason};
    }

    const receipt = {
        effectId,
        outcome    : RECEIPT_OUTCOMES.accepted,
        inputDigest: existing.inputDigest,
        ...(existing.inputKey ? {inputKey: existing.inputKey} : {}),
        acceptedAt: observation.observedAt ?? new Date(host.now()).toISOString(),
        settledBy : 'observation',
        digest    : observation.digest ?? null,
        references: existing.references ?? []
    }, next = withReceipt(record, receipt);

    await persistSetupRecord(recordPath, next, host);

    return {record: next, receipt, settled: true, reason: null};
}

/**
 * @summary Writes the run's `verification` section and the `verify` receipt that summarizes it in ONE
 * write — the witness effect's sub-step receipts land as each is accepted, so an interruption keeps what
 * the plane already answered and a resume never writes the witness again (bootstrap-record decision §3).
 * Same writer, same file, same owner-only atomic path as every other receipt.
 * @param {Object} options
 * @param {Object} options.record
 * @param {String} options.recordPath
 * @param {Object} options.host From {@link createHost}.
 * @param {Object} options.verification The section as the effect holds it now.
 * @param {Object} options.receipt The `verify` receipt (`{effectId: 'verify', outcome, …}`).
 * @returns {Promise<{record: Object}>}
 */
export async function recordVerification({record, recordPath, host, verification, receipt}) {
    const
        existing   = findReceipt(record, EFFECT_IDS.verify),
        newAttempt = Boolean(existing && existing.inputDigest !== receipt.inputDigest && (
            existing.outcome === RECEIPT_OUTCOMES.accepted ||
            (existing.inputKey ?? null) !== (receipt.inputKey ?? null)
        )),
        baseRecord = newAttempt
            ? archiveReplacedReceipt(record, existing, {
                reason   : (existing.inputKey ?? null) !== (receipt.inputKey ?? null) ? RETIRE_REASONS.inputChanged : RETIRE_REASONS.reapplied,
                retiredAt: receipt.startedAt ?? new Date(host.now()).toISOString()
            })
            : record,
        next       = withReceipt(withVerification(baseRecord, verification), receipt);

    await persistSetupRecord(recordPath, next, host);

    return {record: next};
}

/**
 * @summary Admits a credential REFERENCE before the record sees it: the answer must be the absolute path
 * of a regular file this process can read. A pasted token is not a path, so it is refused here and never
 * recorded, and the verdict repeats nothing of the input — a refusal names the rule, never the value.
 * @param {Object} options
 * @param {*}      options.answer
 * @param {Object} [options.fsModule=fsPromises]
 * @returns {Promise<{ok: Boolean, path: String|null, reason: String|null}>}
 */
export async function admitCredentialReference({answer, fsModule = fsPromises}) {
    const text = typeof answer === 'string' ? answer.trim() : '';

    if (!text || !path.isAbsolute(text)) {
        return {ok: false, path: null, reason: 'not the absolute path of a file; the value was not recorded'};
    }

    try {
        if (!(await fsModule.stat(text)).isFile()) {
            return {ok: false, path: null, reason: 'the path is not a regular file; the value was not recorded'};
        }

        await fsModule.access(text, fsPromises.constants.R_OK);
    } catch {
        return {ok: false, path: null, reason: 'no readable file at that path; the value was not recorded'};
    }

    return {ok: true, path: text, reason: null};
}

/**
 * @summary Records one consent: a choice or a reference, never a secret value — the record has no slot for
 * one, and this writer refuses anything but a short scalar.
 * @param {Object} options
 * @param {String} options.stepId
 * @param {String|Number|Boolean} options.answer
 * @param {Object} options.record
 * @param {String} options.recordPath
 * @param {Object} options.host
 * @returns {Promise<{record: Object, consent: Object}>}
 */
export async function recordConsent({stepId, answer, record, recordPath, host}) {
    if (!['string', 'number', 'boolean'].includes(typeof answer) || (typeof answer === 'string' && answer.length > 256)) {
        throw new Error(`recordConsent: the answer for '${stepId}' must be a choice or a reference (a short scalar).`);
    }

    if (stepId === 'desktop-wake' && !Object.values(DESKTOP_WAKE_CHOICES).includes(answer)) {
        throw new Error(`recordConsent: the answer for 'desktop-wake' must be '${DESKTOP_WAKE_CHOICES.enabled}' or '${DESKTOP_WAKE_CHOICES.declined}'.`);
    }

    const
        consent = {stepId, answer, consentedAt: new Date(host.now()).toISOString()},
        next    = withConsent(record, consent);

    await persistSetupRecord(recordPath, next, host);

    return {record: next, consent};
}

/**
 * @summary A TCP reachability read for a published port — a coordinate check, never an identity proof
 * (the served-plane step is the identity proof).
 * @param {Object} options
 * @param {String}   [options.host='127.0.0.1']
 * @param {Number}   options.port
 * @param {Number}   [options.timeoutMs=1000]
 * @param {Function} [options.connect=net.connect]
 * @returns {Promise<{open: Boolean, reason: String|null}>}
 */
export function probePort({host = '127.0.0.1', port, timeoutMs = 1000, connect = net.connect}) {
    return new Promise(resolve => {
        const socket = connect({host, port});

        socket.setTimeout(timeoutMs);
        socket.once('connect', () => { socket.destroy(); resolve({open: true, reason: null}) });
        socket.once('timeout', () => { socket.destroy(); resolve({open: false, reason: `no answer on ${host}:${port} within ${timeoutMs} ms`}) });
        socket.once('error', error => { socket.destroy(); resolve({open: false, reason: error.message}) });
    });
}
