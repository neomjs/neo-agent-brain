/**
 * @module ai/services/fleet/wakeReceiverSetup
 * @summary Host bootstrap, ownership reconciliation, owner-private records preparation, and cold zero-route
 * manifest setup for the per-user macOS desktop wake receiver (`com.neomjs.agent-os-wake`).
 *
 * Designed as one shared substrate for both CLI (`ai/scripts/setup/firstRun.mjs`) and Fleet setup callers
 * without reading Agent OS config (`AiConfig`) or `process.env` directly: callers pass resolved paths and a
 * `createHost()` adapter (filesystem, command runner, clock, platform, UID, HTTP listener probe).
 */

import http                   from 'node:http';
import os                     from 'node:os';
import path                   from 'node:path';
import {writeFileAtomic}      from '../shared/atomicFileWrite.mjs';
import {runtimeGenerationPin} from './runtimeGeneration.mjs';
import {contentDigest}        from './setupRunRecord.mjs';
import {
    PRIVATE_DIR_MODE,
    PRIVATE_FILE_MODE,
    WAKE_RECEIVER_CUSTODY_FILE,
    WAKE_RECEIVER_CUSTODY_SCHEMA_VERSION,
    WAKE_RECEIVER_MANIFEST_SCHEMA_VERSION,
    inspectOwnedPath,
    inspectWakeSetupState,
    resolveHostUid,
    safeLstat,
    summarizeOwnedCustodySpec,
    supervisorMatchesDeclaration,
    writeCustodyRecord
} from './wakeReceiverCustody.mjs';
import {
    WAKE_RECEIVER_DEFAULT_HOST,
    WAKE_RECEIVER_DEFAULT_PORT,
    WAKE_RECEIVER_ENTRYPOINT,
    WAKE_RECEIVER_LABEL,
    WAKE_RECEIVER_PLIST_NAME,
    assertSafeAbsolutePath,
    extractReceiverDeclaration,
    parseLaunchAgentPlist,
    serializeWakeReceiverPlist
} from './wakeReceiverPlist.mjs';

export {
    WAKE_RECEIVER_CUSTODY_FILE,
    WAKE_RECEIVER_CUSTODY_SCHEMA_VERSION,
    WAKE_RECEIVER_DEFAULT_HOST,
    WAKE_RECEIVER_DEFAULT_PORT,
    WAKE_RECEIVER_ENTRYPOINT,
    WAKE_RECEIVER_LABEL,
    WAKE_RECEIVER_MANIFEST_SCHEMA_VERSION,
    WAKE_RECEIVER_PLIST_NAME,
    extractReceiverDeclaration,
    parseLaunchAgentPlist,
    serializeWakeReceiverPlist
};

/**
 * Allowed consent choices for the `desktop-wake` recipe question.
 * @type {Object}
 */
export const DESKTOP_WAKE_CHOICES = Object.freeze({
    enabled : 'enabled',
    declined: 'declined'
});

/**
 * Host OS platforms where user-owned `launchd` receiver supervision is supported.
 * @type {String[]}
 */
export const SUPPORTED_WAKE_PLATFORMS = Object.freeze(['darwin']);

const LAUNCHD_READY_ATTEMPTS = 20;
const LAUNCHD_READY_DELAY_MS = 100;

function resolvePlatform(host) {
    return typeof host?.platform === 'function'
        ? host.platform()
        : (typeof host?.platform === 'string' ? host.platform : null);
}

/**
 * @summary Resolves all host paths and endpoint defaults for the desktop wake receiver from a setup layout.
 * Resolves `LaunchAgents` from `layout.homeDir` or `os.homedir()`, independent of `stateRoot`.
 * @param {Object} [layout={}]
 * @param {Object} [options={}]
 * @param {Boolean} [options.declined=false]
 * @param {Boolean} [options.supported=true]
 * @returns {Object}
 */
export function resolveWakeSetupPaths(layout = {}, {declined = false, supported = true} = {}) {
    const
        stateRoot                = layout.stateRoot ?? (layout.secretsDir ? path.dirname(layout.secretsDir) : null),
        homeDir                  = layout.homeDir ? path.resolve(layout.homeDir) : os.homedir(),
        wakeStateDir             = layout.wakeStateDir ?? (stateRoot ? path.join(stateRoot, 'wake-receiver') : null),
        receiverlessWakeStateDir = layout.receiverlessWakeStateDir ?? (stateRoot ? path.join(stateRoot, 'wake-receiver-disabled') : null),
        selectedStateDir         = declined || !supported ? receiverlessWakeStateDir : wakeStateDir,
        runtimeGeneration        = layout.runtime?.generation ? runtimeGenerationPin(layout.runtime.generation) : null;

    return {
        stateRoot,
        homeDir,
        wakeStateDir,
        receiverlessWakeStateDir,
        selectedStateDir,
        recordsDir  : selectedStateDir ? path.join(selectedStateDir, 'records') : null,
        manifestPath: layout.wakeManifestPath ?? (wakeStateDir ? path.join(wakeStateDir, 'manifest.json') : null),
        custodyPath : layout.wakeCustodyPath ?? (wakeStateDir ? path.join(wakeStateDir, WAKE_RECEIVER_CUSTODY_FILE) : null),
        envFile     : layout.envFile ?? (stateRoot ? path.join(stateRoot, 'config', 'local-agent-os.env') : null),
        plistPath   : layout.wakePlistPath ?? path.join(homeDir, 'Library', 'LaunchAgents', WAKE_RECEIVER_PLIST_NAME),
        host        : layout.wakeHost ?? WAKE_RECEIVER_DEFAULT_HOST,
        port        : layout.wakePort ?? WAKE_RECEIVER_DEFAULT_PORT,
        runtimeRoot : runtimeGeneration?.runtimeRoot ?? layout.runtime?.runtimeRoot ?? layout.repoRoot ?? null,
        executable  : runtimeGeneration?.executable ?? layout.runtime?.executable ?? layout.nodeBin ?? null,
        runtimeGeneration,
        templatePath: layout.wakeTemplatePath ?? (layout.repoRoot ? path.join(layout.repoRoot, 'deploy', 'host', WAKE_RECEIVER_PLIST_NAME) : null),
        extraEnv    : layout.runtime?.env && typeof layout.runtime.env === 'object' ? {...layout.runtime.env} : {}
    };
}

/**
 * @summary Selects which receiver state directory supplies `<stateDir>/records` for Compose (`write-env`).
 * @param {Object} [layout={}]
 * @param {Object} [options={}]
 * @param {String|null} [options.consentAnswer=null]
 * @param {Boolean}     [options.supported=true]
 * @returns {String|null}
 */
export function selectWakeRecordsStateDir(layout = {}, {consentAnswer = null, supported = true} = {}) {
    const {selectedStateDir} = resolveWakeSetupPaths(layout, {
        declined: consentAnswer === DESKTOP_WAKE_CHOICES.declined,
        supported
    });

    return selectedStateDir ? assertSafeAbsolutePath(selectedStateDir, 'wake records stateDir') : null;
}

async function assertOwnedExistingPath(targetPath, fsModule, hostUid, {type = null, symlinkLabel, ownerLabel = ''}) {
    const check = await inspectOwnedPath(targetPath, fsModule, {hostUid, type});

    if (!check.exists || check.ok) {
        return check;
    }

    const
        ownerPrefix = ownerLabel ? `${ownerLabel} ` : '',
        errorByCode = {
            symlink      : () => `wakeReceiverSetup: refusing symbolic link for ${symlinkLabel} at ${targetPath}.`,
            'not-dir'    : () => `wakeReceiverSetup: '${targetPath}' exists and is not a directory.`,
            'not-file'   : () => `wakeReceiverSetup: '${targetPath}' exists and is not a regular file.`,
            'foreign-uid': () => `wakeReceiverSetup: refusing foreign ownership on ${ownerPrefix}'${targetPath}' (uid ${check.stat.uid}, expected ${hostUid}).`
        },
        message     = errorByCode[check.code]?.();

    throw message ? new Error(message) : check.error;
}

/**
 * @summary Inspects `<stateDir>/records` without mutating it, verifying ownership, non-symlink safety, and `0700` privacy.
 * @param {String} stateDir
 * @param {Object} host
 * @returns {Promise<{ok:Boolean, stateDir:String, recordsDir:String, reason:String|null}>}
 */
export async function inspectWakeRecordsDir(stateDir, host) {
    assertSafeAbsolutePath(stateDir, 'stateDir');

    const
        fsModule   = host.fsModule,
        hostUid    = resolveHostUid(host),
        recordsDir = path.join(stateDir, 'records'),
        targets    = [
            {targetPath: stateDir, label: 'wake stateDir', notDirLabel: 'wake stateDir', requirePrivateMode: false},
            {targetPath: recordsDir, label: 'wake records directory', notDirLabel: 'wake records path', requirePrivateMode: true}
        ];

    for (const {targetPath, label, notDirLabel, requirePrivateMode} of targets) {
        const check = await inspectOwnedPath(targetPath, fsModule, {hostUid, type: 'dir', requirePrivateMode});

        if (check.ok) {
            continue;
        }

        const reasonByCode = {
            enoent         : () => `${recordsDir} does not exist`,
            symlink        : () => `refusing symbolic link for ${label} at ${targetPath}`,
            'not-dir'      : () => `${notDirLabel} at ${targetPath} is not a directory`,
            'foreign-uid'  : () => `${label} at ${targetPath} is owned by UID ${check.stat.uid}, expected ${hostUid}`,
            'insecure-mode': () => `${label} at ${targetPath} is accessible beyond its owner`
        };

        return {
            ok    : false,
            stateDir,
            recordsDir,
            reason: reasonByCode[check.code]?.() ?? `${targetPath} cannot be inspected (${check.error.message})`
        };
    }

    return {ok: true, stateDir, recordsDir, reason: null};
}

/**
 * @summary Prepares owner-private `<stateDir>/records` (`0700`) for the local Compose bind while refusing symlinks
 * or foreign ownership and preserving existing records and unrelated file permissions.
 * @param {String} stateDir
 * @param {Object} host
 * @returns {Promise<{stateDir:String, recordsDir:String, created:Boolean}>}
 */
export async function prepareWakeRecordsDir(stateDir, host) {
    assertSafeAbsolutePath(stateDir, 'stateDir');

    const
        fsModule   = host.fsModule,
        hostUid    = resolveHostUid(host),
        recordsDir = path.join(stateDir, 'records'),
        stateCheck = await assertOwnedExistingPath(stateDir, fsModule, hostUid, {type: 'dir', symlinkLabel: 'stateDir'});

    if (!stateCheck.exists) {
        await fsModule.mkdir(stateDir, {recursive: true, mode: PRIVATE_DIR_MODE});
    }

    const recordsCheck = await assertOwnedExistingPath(recordsDir, fsModule, hostUid, {type: 'dir', symlinkLabel: 'records directory'});
    let   created      = false,
          recordsStat  = recordsCheck.stat;

    if (!recordsCheck.exists) {
        await fsModule.mkdir(recordsDir, {mode: PRIVATE_DIR_MODE});
        created     = true;
        recordsStat = await safeLstat(fsModule, recordsDir);
    }

    if (typeof recordsStat?.mode === 'number' && (recordsStat.mode & 0o777) !== PRIVATE_DIR_MODE && typeof fsModule.chmod === 'function') {
        await fsModule.chmod(recordsDir, PRIVATE_DIR_MODE);
    }

    return {stateDir, recordsDir, created};
}

/**
 * @summary Ensures a valid owner-private (`0600`) zero-route manifest exists only when creating on a fresh
 * owned path; never overwrites an existing valid, signed, or ambiguous manifest.
 * @param {String} manifestPath
 * @param {Object} host
 * @returns {Promise<{created:Boolean, existing:Boolean, path:String, routeCount:Number}>}
 */
export async function ensureColdWakeManifest(manifestPath, host) {
    assertSafeAbsolutePath(manifestPath, 'manifestPath');

    const
        fsModule    = host.fsModule,
        hostUid     = resolveHostUid(host),
        parentDir   = path.dirname(manifestPath),
        parentCheck = await assertOwnedExistingPath(parentDir, fsModule, hostUid, {symlinkLabel: 'manifest parent', ownerLabel: 'manifest parent'});

    if (!parentCheck.exists) {
        await fsModule.mkdir(parentDir, {recursive: true, mode: PRIVATE_DIR_MODE});
    }

    const manifestCheck = await assertOwnedExistingPath(manifestPath, fsModule, hostUid, {type: 'file', symlinkLabel: 'manifest', ownerLabel: 'manifest'});

    if (manifestCheck.exists) {
        try {
            const parsed = JSON.parse(await fsModule.readFile(manifestPath, 'utf8'));

            return {
                created   : false,
                existing  : true,
                path      : manifestPath,
                routeCount: parsed?.routes && typeof parsed.routes === 'object' ? Object.keys(parsed.routes).length : 0
            };
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                throw error;
            }
        }
    }

    const coldContent = `${JSON.stringify({schemaVersion: WAKE_RECEIVER_MANIFEST_SCHEMA_VERSION, routes: {}}, null, 2)}\n`;

    await fsModule.writeFile(manifestPath, coldContent, {mode: PRIVATE_FILE_MODE, flag: 'wx'});

    if (typeof fsModule.chmod === 'function') {
        await fsModule.chmod(manifestPath, PRIVATE_FILE_MODE);
    }

    return {created: true, existing: false, path: manifestPath, routeCount: 0};
}

/**
 * @summary Sends a non-mutating unknown-subscription `POST /wake` probe to verify whether a Neo wake receiver
 * daemon (rather than a foreign listener) is serving on `host:port`.
 * @param {Object} [options={}]
 * @param {String} [options.host='127.0.0.1']
 * @param {Number} options.port
 * @param {Number} [options.timeoutMs=1500]
 * @returns {Promise<{listening:Boolean, wakeReceiver:Boolean, statusCode:Number|null, reason:String|null}>}
 */
export function probeWakeReceiverHttp({host = WAKE_RECEIVER_DEFAULT_HOST, port, timeoutMs = 1500} = {}) {
    return new Promise(resolve => {
        const req = http.request({
            host,
            port,
            path   : '/wake',
            method : 'POST',
            headers: {
                'content-type'              : 'application/json',
                'content-length'            : '2',
                'x-neo-wake-subscription-id': '__setup_probe__'
            }
        }, res => {
            let body = '';

            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk });
            res.on('end', () => {
                let parsed = null;

                try {
                    parsed = JSON.parse(body);
                } catch {
                    // non-JSON responses fall through as foreign HTTP listeners
                }

                const wakeReceiver = res.statusCode === 404 && parsed?.error === 'unknown-subscription';

                resolve({
                    listening : true,
                    wakeReceiver,
                    statusCode: res.statusCode ?? null,
                    reason    : wakeReceiver ? null : `foreign HTTP listener on ${host}:${port} answered HTTP ${res.statusCode}`
                });
            });
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`timed out after ${timeoutMs} ms probing ${host}:${port}`));
        });
        req.on('error', error => {
            resolve({
                listening   : error?.code === 'ECONNRESET' || error?.code === 'EPIPE',
                wakeReceiver: false,
                statusCode  : null,
                reason      : error.message
            });
        });
        req.end('{}');
    });
}

function launchctlDomain(hostUid) {
    return hostUid !== null && hostUid !== undefined ? `gui/${hostUid}` : 'gui/501';
}

function parseLaunchctlEnvBlock(lines) {
    const env        = {};
    let   currentKey = null;

    for (const rawLine of lines) {
        const match = rawLine.match(/^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:=>|=)[ \t]*(.*)$/);

        if (match) {
            currentKey      = match[1];
            env[currentKey] = match[2].trim();
        } else if (currentKey !== null && rawLine.trim().length > 0) {
            env[currentKey] = `${env[currentKey]}\n${rawLine.trim()}`;
        }
    }

    return env;
}

function parseLaunchctlPrint(stdout) {
    const
        fields        = new Map(),
        blocks        = new Map(),
        collectedKeys = new Set(['arguments', 'inherited environment', 'default environment', 'environment']),
        stack         = [];
    let topDepth = 0,
        sawRoot  = false;

    for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) {
            continue;
        }

        if (!sawRoot) {
            sawRoot = true;

            if (!/^[ \t]*(?:arguments|inherited environment|default environment|environment|properties|endpoints|dynamic endpoints|pid-local endpoints|spawned environment|resource limits|semaphores|resource coalition|jetsam coalition)[ \t]*=/i.test(line) &&
                /^[ \t]*[^\s=].*=[ \t]*\{[ \t]*$/.test(line)) {
                topDepth = 1;
                stack.push(null);
                continue;
            }
        }

        if (/^[ \t]*\}[ \t]*$/.test(line)) {
            const closed = stack.pop();

            if (closed?.lines && stack.length === topDepth) {
                blocks.set(closed.key, closed.lines);
            }

            continue;
        }

        if (stack.length === topDepth) {
            const blockMatch = !/=>/.test(line)
                ? line.match(/^[ \t]*([^\s=][^=]*?)[ \t]*=[ \t]*\{[ \t]*$/)
                : null;

            if (blockMatch) {
                const key = blockMatch[1].trim().toLowerCase();

                stack.push({key, lines: collectedKeys.has(key) ? [] : null});
                continue;
            }

            const scalarMatch = line.match(/^[ \t]*([A-Za-z][A-Za-z0-9 _-]*?)[ \t]*=[ \t]*(?!>)(.*)$/);

            if (scalarMatch) {
                fields.set(scalarMatch[1].trim().toLowerCase(), scalarMatch[2].trim());
            }

            continue;
        }

        const current = stack[stack.length - 1] ?? null;

        if (current?.lines) {
            current.lines.push(line);
        } else if (/=[>]?[ \t]*\{[ \t]*$/.test(line)) {
            stack.push({key: null, lines: null});
        }
    }

    const
        pidRaw   = fields.get('pid') ?? '',
        pid      = /^\d+$/.test(pidRaw) ? Number(pidRaw) : null,
        argLines = blocks.get('arguments'),
        readEnv  = key => blocks.has(key) ? parseLaunchctlEnvBlock(blocks.get(key)) : null;

    return {
        loaded              : true,
        running             : (fields.get('state') ?? '').toLowerCase() === 'running' || (Number.isInteger(pid) && pid > 0),
        pid,
        program             : fields.get('program') || null,
        plist               : fields.get('path') || null,
        workingDirectory    : fields.get('working directory') || null,
        arguments           : argLines ? argLines.map(item => item.trim()).filter(Boolean) : null,
        inheritedEnvironment: readEnv('inherited environment'),
        defaultEnvironment  : readEnv('default environment'),
        environment         : readEnv('environment')
    };
}

const EMPTY_SUPERVISOR = Object.freeze({
    loaded              : false,
    running             : false,
    pid                 : null,
    program             : null,
    plist               : null,
    workingDirectory    : null,
    arguments           : null,
    inheritedEnvironment: null,
    defaultEnvironment  : null,
    environment         : null
});

async function inspectSupervisor(host, hostUid) {
    const
        domain        = launchctlDomain(hostUid),
        serviceTarget = `${domain}/${WAKE_RECEIVER_LABEL}`;

    try {
        const result = await host.run('launchctl', ['print', serviceTarget], {});

        return {domain, serviceTarget, ...parseLaunchctlPrint(result?.stdout ?? '')};
    } catch (error) {
        const
            text     = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`,
            notFound = /Could not find service|service cannot be found|No such process|113/i.test(text);

        return {domain, serviceTarget, ...EMPTY_SUPERVISOR, ...(notFound ? {} : {queryError: error.message})};
    }
}

const inspectSetup = (paths, target, host) => inspectWakeSetupState({
    paths,
    target,
    host,
    inspectSupervisor,
    defaultProbeListener: probeWakeReceiverHttp
});

function skippedWakeEffect(reason) {
    return {
        present              : false,
        running              : false,
        skipped              : true,
        wakeDeliveryAvailable: false,
        digest               : null,
        reason
    };
}

/**
 * @summary Observes host OS support and whether installing, adopting, upgrading, or starting `com.neomjs.agent-os-wake`
 * is planned for the `desktop-wake` recipe question.
 * @param {Object} options
 * @param {Object} options.layout
 * @param {Object} options.host
 * @param {Object} [options.target={}]
 * @returns {Promise<Object>}
 */
export async function observeDesktopWakeQuestion({layout, host, target = {}}) {
    const
        platform = resolvePlatform(host),
        paths    = resolveWakeSetupPaths(layout),
        endpoint = `http://${paths.host}:${paths.port}`;

    if (!SUPPORTED_WAKE_PLATFORMS.includes(platform)) {
        return {
            supported   : false,
            platform    : platform ?? 'unknown',
            serviceLabel: WAKE_RECEIVER_LABEL,
            plistPath   : paths.plistPath,
            endpoint,
            action      : 'unsupported',
            reason      : `host OS '${platform ?? 'unknown'}' has no launchd desktop wake receiver; wake delivery unavailable while ordinary local plane setup remains available`
        };
    }

    const
        inspection   = await inspectSetup(paths, target, host),
        actionByKind = {
            'owned-stopped'         : 'start',
            'owned-upgrade'         : inspection.endpointMoved ? 'rebind and restart' : 'upgrade and restart',
            'owned-installing-ready': 'finalize ownership custody',
            'owned-running'         : 'adopt running service',
            'corroborated-legacy'   : 'adopt corroborated legacy service',
            conflict                : 'resolve custody conflict before install'
        },
        action       = actionByKind[inspection.kind] ?? 'install and start';

    return {
        supported    : true,
        platform,
        serviceLabel : WAKE_RECEIVER_LABEL,
        plistPath    : paths.plistPath,
        stateDir     : paths.wakeStateDir,
        manifestPath : paths.manifestPath,
        endpoint,
        action,
        conflict     : inspection.conflict ?? null,
        planSummary  : `${WAKE_RECEIVER_LABEL} (${action} at ${endpoint})`,
        promptSummary: `choose 'enabled' to ${action} ${WAKE_RECEIVER_LABEL}, or 'declined' for a receiver-less local plane`
    };
}

async function observeResolvedWakeEffect(paths, target, host) {
    const
        inspection = await inspectSetup(paths, target, host),
        digest     = inspection.plistRead?.digest ?? null,
        owned      = Boolean(inspection.owned);

    if (inspection.kind === 'conflict') {
        return {
            present: true,
            running: Boolean(inspection.supervisor?.running),
            owned,
            digest : null,
            problem: inspection.conflict
        };
    }

    if (inspection.kind === 'absent' || inspection.kind === 'owned-absent') {
        return {
            present    : false,
            running    : false,
            owned,
            cleanAbsent: inspection.kind === 'absent',
            digest     : null,
            reason     : `LaunchAgent '${WAKE_RECEIVER_LABEL}' is not installed`
        };
    }

    if (inspection.kind === 'owned-stopped') {
        return {
            present: false,
            running: false,
            owned  : true,
            digest,
            reason : `LaunchAgent '${WAKE_RECEIVER_LABEL}' exists on disk but is not loaded or listening on ${paths.host}:${paths.port}`
        };
    }

    if (inspection.kind === 'owned-upgrade' || inspection.kind === 'owned-installing-ready') {
        const installing = inspection.kind === 'owned-installing-ready';

        return {
            present       : true,
            running       : installing || Boolean(inspection.supervisor?.running && inspection.activeListener?.wakeReceiver),
            owned         : true,
            upgradePending: true,
            digest,
            problem       : null,
            reason        : installing
                ? `LaunchAgent '${WAKE_RECEIVER_LABEL}' is running and awaiting custody finalization`
                : `LaunchAgent '${WAKE_RECEIVER_LABEL}' declaration differs from current runtime or endpoint; update required`
        };
    }

    return {
        present              : true,
        running              : true,
        owned,
        wakeDeliveryAvailable: true,
        adopted              : inspection.kind === 'corroborated-legacy' || inspection.kind === 'owned-running',
        digest,
        problem              : null
    };
}

/**
 * @summary Live observation of the `start-wake-receiver` effect: requires custody/corroboration, loaded running
 * supervisor with matching program, live `/wake` listener, and matching runtime/endpoint declaration.
 * @param {Object} options
 * @param {Object} options.layout
 * @param {Object} options.target
 * @param {Object|null} [options.record=null]
 * @param {Object} options.host
 * @returns {Promise<Object>}
 */
export async function observeWakeReceiverEffect({layout, target, record = null, host}) {
    const
        platform = resolvePlatform(host),
        consent  = record?.consents?.find(row => row.stepId === 'desktop-wake')?.answer ?? null;

    if (!SUPPORTED_WAKE_PLATFORMS.includes(platform)) {
        return skippedWakeEffect(`host OS '${platform ?? 'unknown'}' does not support LaunchAgent wake receivers`);
    }

    if (consent === DESKTOP_WAKE_CHOICES.declined) {
        return skippedWakeEffect('desktop wake receiver declined; local plane uses receiver-less records dir');
    }

    return observeResolvedWakeEffect(resolveWakeSetupPaths(layout), target, host);
}

async function waitForListenerAndSupervisor({paths, expectedDeclaration, host, hostUid}) {
    const
        probeFn     = host.probeWakeListener ?? probeWakeReceiverHttp,
        maxAttempts = Number.isInteger(host.wakeReadinessAttempts) && host.wakeReadinessAttempts > 0
            ? host.wakeReadinessAttempts
            : LAUNCHD_READY_ATTEMPTS,
        delayMs     = Number.isInteger(host.wakeReadinessDelayMs) && host.wakeReadinessDelayMs >= 0
            ? host.wakeReadinessDelayMs
            : LAUNCHD_READY_DELAY_MS;

    let lastSupervisor = null, lastListener = null, supervisorMismatch = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        lastSupervisor     = await inspectSupervisor(host, hostUid);
        lastListener       = await probeFn({host: paths.host, port: paths.port});
        supervisorMismatch = supervisorMatchesDeclaration(lastSupervisor, paths.plistPath, expectedDeclaration);

        if (lastSupervisor.loaded && lastSupervisor.running && !supervisorMismatch && lastListener.wakeReceiver) {
            return {supervisor: lastSupervisor, listener: lastListener};
        }

        if (attempt + 1 < maxAttempts && delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }

    const detail = !lastSupervisor?.loaded
        ? `launchd service '${WAKE_RECEIVER_LABEL}' is not loaded`
        : supervisorMismatch
            ? supervisorMismatch
            : !lastSupervisor.running
                ? `launchd service '${WAKE_RECEIVER_LABEL}' is not running`
                : lastListener?.reason ?? `wake listener did not answer on ${paths.host}:${paths.port}`;

    throw new Error(`wakeReceiverSetup: ${detail} after launchctl bootstrap.`);
}

async function assertObservedReady({paths, target, host}) {
    const observed = await observeResolvedWakeEffect(paths, target, host);

    if (!observed.present || !observed.running || observed.problem || observed.upgradePending) {
        throw new Error(`wakeReceiverSetup: post-reconciliation observation failed — ${observed.problem ?? observed.reason ?? 'receiver not ready'}.`);
    }

    return observed;
}

/**
 * @summary Handler for `start-wake-receiver`: enforces ownership/custody before any mutation, prepares owner-private
 * records + cold zero-route manifest if genuinely fresh, persists intended custody prior to the first service mutation
 * so interrupted installs recover cleanly, adopts corroborated running services with zero extra listeners, installs or
 * upgrades cleanly via `launchctl`, and re-observes completion before returning accepted.
 * @param {Object} input
 * @param {Object} host
 * @returns {Promise<{digest:String, references:String[], action:String}>}
 */
export async function reconcileWakeReceiverService(input, host) {
    const
        platform = resolvePlatform(host),
        hostUid  = resolveHostUid(host);

    if (!SUPPORTED_WAKE_PLATFORMS.includes(platform)) {
        throw new Error(`wakeReceiverSetup: cannot start LaunchAgent on unsupported OS '${platform ?? 'unknown'}'.`);
    }

    if (!input?.target?.planeId) {
        throw new Error('wakeReceiverSetup: target.planeId is required before binding the wake receiver.');
    }

    const paths = resolveWakeSetupPaths({
        stateRoot       : input.stateRoot ?? (input.stateDir ? path.dirname(input.stateDir) : null),
        homeDir         : input.homeDir,
        envFile         : input.envFile,
        wakeStateDir    : input.stateDir,
        wakeManifestPath: input.manifestPath,
        wakeCustodyPath : input.custodyPath,
        wakePlistPath   : input.plistPath,
        wakeHost        : input.host,
        wakePort        : input.port,
        runtime         : {
            runtimeRoot: input.runtimeRoot,
            executable : input.executable,
            generation : input.runtimeGeneration,
            env        : input.extraEnv
        }
    });

    assertSafeAbsolutePath(paths.plistPath, 'plistPath');
    assertSafeAbsolutePath(paths.manifestPath, 'manifestPath');
    assertSafeAbsolutePath(paths.wakeStateDir, 'stateDir');
    assertSafeAbsolutePath(paths.runtimeRoot, 'runtimeRoot');
    assertSafeAbsolutePath(paths.executable, 'executable');

    const
        entrypointPath = path.join(paths.runtimeRoot, WAKE_RECEIVER_ENTRYPOINT),
        entryCheck     = await inspectOwnedPath(entrypointPath, host.fsModule, {type: 'file', allowSymlink: true});

    if (!entryCheck.ok) {
        throw entryCheck.code === 'enoent'
            ? new Error(`wakeReceiverSetup: runtimeRoot '${paths.runtimeRoot}' carries no ${WAKE_RECEIVER_ENTRYPOINT}.`)
            : entryCheck.code === 'not-file'
                ? new Error(`wakeReceiverSetup: '${entrypointPath}' is not a regular file.`)
                : entryCheck.error;
    }

    const inspection = await inspectSetup(paths, input.target, host);

    if (inspection.kind === 'conflict') {
        throw new Error(`wakeReceiverSetup: refusing takeover — ${inspection.conflict}.`);
    }

    await prepareWakeRecordsDir(paths.wakeStateDir, host);
    await ensureColdWakeManifest(paths.manifestPath, host);

    const
        persistCustody = ({plistDigest, environment, adoptedFrom, installState = 'active', previousOwned = null}) => writeCustodyRecord({
            custodyPath: paths.custodyPath,
            hostUid,
            target     : input.target,
            paths,
            plistDigest,
            environment,
            adoptedFrom,
            installState,
            previousOwned,
            host
        }),
        finalizeReconcile = async (plistDigest, action, adoptedFrom = null, environment = {}) => {
            if (adoptedFrom !== null) {
                await persistCustody({plistDigest, environment, adoptedFrom});
            }

            await assertObservedReady({paths, target: input.target, host});

            return {digest: plistDigest, references: [paths.plistPath, paths.manifestPath], action};
        };

    if (inspection.kind === 'owned-running') {
        return finalizeReconcile(inspection.plistRead.digest, 'adopted');
    }

    if (inspection.kind === 'owned-installing-ready' || inspection.kind === 'corroborated-legacy') {
        const isLegacy = inspection.kind === 'corroborated-legacy';

        return finalizeReconcile(
            inspection.plistRead.digest,
            isLegacy ? 'adopted-legacy' : 'adopted',
            isLegacy ? 'corroborated-legacy' : (inspection.custodyRead.value?.adoptedFrom ?? 'fresh-install'),
            inspection.plistRead.declaration?.environment ?? {}
        );
    }

    if (typeof input.templateXml !== 'string' || input.templateXml.length === 0) {
        throw new Error('wakeReceiverSetup: LaunchAgent template XML is required when installing or upgrading.');
    }

    const
        xml      = serializeWakeReceiverPlist({
            templateXml      : input.templateXml,
            executable       : paths.executable,
            runtimeRoot      : paths.runtimeRoot,
            manifestPath     : paths.manifestPath,
            stateDir         : paths.wakeStateDir,
            host             : paths.host,
            port             : paths.port,
            runtimeGeneration: paths.runtimeGeneration,
            extraEnv         : paths.extraEnv
        }),
        expectedDeclaration   = extractReceiverDeclaration(parseLaunchAgentPlist(xml, {allowComments: false})),
        digest                = contentDigest(xml),
        domain                = launchctlDomain(hostUid),
        service               = `${domain}/${WAKE_RECEIVER_LABEL}`,
        [adoptedFrom, action] = inspection.kind === 'owned-upgrade'
            ? (inspection.endpointMoved ? ['endpoint-move', 'rebound'] : ['upgrade', 'upgraded'])
            : inspection.kind === 'owned-stopped'
                ? ['restarted', 'started']
                : ['fresh-install', 'installed'];

    if (inspection.kind === 'owned-upgrade') {
        const recheck = await inspectSetup(paths, input.target, host);

        if (recheck.kind === 'conflict') {
            throw new Error(`wakeReceiverSetup: custody recheck before replacement failed — ${recheck.conflict}.`);
        }
    }

    // Persist intended ownership BEFORE writing the plist or mutating launchd so interrupted installs never look foreign.
    await persistCustody({
        plistDigest  : digest,
        environment  : expectedDeclaration.environment,
        adoptedFrom,
        installState : 'installing',
        previousOwned: inspection.custodyRead?.exists ? summarizeOwnedCustodySpec(inspection.custodyRead.value) : null
    });

    if (inspection.supervisor?.loaded || inspection.kind === 'owned-upgrade' || inspection.kind === 'owned-stopped') {
        await host.run('launchctl', ['bootout', service], {}).catch(() => null);
    }

    await host.fsModule.mkdir(path.dirname(paths.plistPath), {recursive: true, mode: 0o755});
    await writeFileAtomic(paths.plistPath, xml, {mode: PRIVATE_FILE_MODE, fsModule: host.fsModule});

    await host.run('launchctl', ['bootstrap', domain, paths.plistPath], {});
    await waitForListenerAndSupervisor({paths, expectedDeclaration, host, hostUid});

    return finalizeReconcile(digest, action, adoptedFrom, expectedDeclaration.environment);
}
