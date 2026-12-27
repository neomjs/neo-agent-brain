/**
 * @module ai/services/fleet/wakeReceiverCustody
 * @summary Ownership custody sidecar, LaunchAgent declaration matching, manifest validation, legacy
 * deployment corroboration, and inspection state machine for `com.neomjs.agent-os-wake`.
 */

import path                       from 'node:path';
import {loadWakeReceiverManifest} from '../../daemons/wake/receiver.mjs';
import {writeFileAtomic}          from '../shared/atomicFileWrite.mjs';
import {contentDigest}            from './setupRunRecord.mjs';
import {
    WAKE_RECEIVER_ENTRYPOINT,
    WAKE_RECEIVER_LABEL,
    extractReceiverDeclaration,
    parseLaunchAgentPlist
} from './wakeReceiverPlist.mjs';

/**
 * Custody sidecar stored inside the receiver state directory to bind a managed installation to UID + plane.
 * @type {String}
 */
export const WAKE_RECEIVER_CUSTODY_FILE = 'setup-custody.json';

/**
 * Current schema version for `setup-custody.json`.
 * @type {Number}
 */
export const WAKE_RECEIVER_CUSTODY_SCHEMA_VERSION = 1;

/**
 * Schema version of `manifest.json` accepted by `ai/daemons/wake/receiver.mjs`.
 * @type {Number}
 */
export const WAKE_RECEIVER_MANIFEST_SCHEMA_VERSION = 1;

/**
 * Owner-only directory mode for receiver state and queued wake records (`0700`).
 * @type {Number}
 */
export const PRIVATE_DIR_MODE = 0o700;

/**
 * Owner-only regular file mode for secrets, manifests, custody records, and plists (`0600`).
 * @type {Number}
 */
export const PRIVATE_FILE_MODE = 0o600;

const
    LOOPBACK_WAKE_HOSTS         = new Set(['127.0.0.1', '::1', 'localhost']),
    LAUNCHD_INTRINSIC_ENV_KEYS  = new Set(['XPC_SERVICE_NAME', 'OSLogRateLimit', 'MallocSpaceEfficient', 'ASL_DISABLE']),
    EXECUTION_OVERRIDE_PREFIXES = ['NODE_', 'DYLD_', 'LD_', 'OPENSSL_', 'SSL_', 'UV_'];

function isExecutionOverrideEnvKey(key) {
    return EXECUTION_OVERRIDE_PREFIXES.some(prefix => key.startsWith(prefix));
}

function normalizeEnvMap(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }

    const result = {};

    for (const key of Object.keys(raw).sort()) {
        if (typeof raw[key] === 'string') {
            result[key] = raw[key];
        }
    }

    return result;
}

function sameEnvMap(left, right) {
    const
        a     = normalizeEnvMap(left),
        b     = normalizeEnvMap(right),
        aKeys = Object.keys(a),
        bKeys = Object.keys(b);

    return aKeys.length === bKeys.length && aKeys.every((key, index) => key === bKeys[index] && a[key] === b[key]);
}

/**
 * @summary Resolves the integer host UID from a setup host adapter when provided.
 * @param {Object} host
 * @returns {Number|null}
 */
export function resolveHostUid(host) {
    if (typeof host?.uid === 'function') {
        const uid = host.uid();

        return Number.isInteger(uid) ? uid : null;
    }

    return Number.isInteger(host?.uid) ? host.uid : null;
}

/**
 * @summary Checks whether a filesystem `stat` UID matches the active host UID when both are known.
 * @param {Object} stat
 * @param {Number|null} hostUid
 * @returns {Boolean}
 */
export function sameOptionalUid(stat, hostUid) {
    return hostUid === null || !Number.isInteger(stat?.uid) || stat.uid === hostUid;
}

/**
 * @summary Runs `lstat` when available on `fsModule`, falling back to `stat` for minimal fixture adapters.
 * @param {Object} fsModule
 * @param {String} targetPath
 * @returns {Promise<Object>}
 */
export async function safeLstat(fsModule, targetPath) {
    if (typeof fsModule.lstat === 'function') {
        return fsModule.lstat(targetPath);
    }

    return fsModule.stat(targetPath);
}

/**
 * @summary Inspects a filesystem path via `safeLstat`, verifying non-symlink safety, expected entry kind
 * (`'file'` | `'dir'`), optional owner UID match, and optional owner-only mode (`0o077` mask).
 * @param {String} targetPath
 * @param {Object} fsModule
 * @param {Object} [options={}]
 * @param {Number|null} [options.hostUid=null]
 * @param {'file'|'dir'|null} [options.type=null]
 * @param {Boolean} [options.requirePrivateMode=false]
 * @param {Boolean} [options.allowSymlink=false]
 * @returns {Promise<{exists:Boolean, ok:Boolean, stat:Object|null, code:String|null, error:Error|null}>}
 */
export async function inspectOwnedPath(targetPath, fsModule, {
    hostUid            = null,
    type               = null,
    requirePrivateMode = false,
    allowSymlink       = false
} = {}) {
    let stat;

    try {
        stat = await safeLstat(fsModule, targetPath);
    } catch (error) {
        const missing = error?.code === 'ENOENT';

        return {exists: !missing, ok: false, stat: null, code: missing ? 'enoent' : 'stat-error', error};
    }

    const code = !allowSymlink && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()
        ? 'symlink'
        : type === 'file' && typeof stat.isFile === 'function' && !stat.isFile()
            ? 'not-file'
            : type === 'dir' && typeof stat.isDirectory === 'function' && !stat.isDirectory()
                ? 'not-dir'
                : !sameOptionalUid(stat, hostUid)
                    ? 'foreign-uid'
                    : requirePrivateMode && typeof stat.mode === 'number' && (stat.mode & 0o077) !== 0
                        ? 'insecure-mode'
                        : null;

    return {exists: true, ok: code === null, stat, code, error: null};
}

function formatOwnedPathConflict(check, targetPath, hostUid, label, readErrorAction = 'cannot be read') {
    const conflictByCode = {
        symlink        : () => `refusing symbolic link for ${label} at ${targetPath}`,
        'not-file'     : () => `${label} at ${targetPath} is not a regular file`,
        'not-dir'      : () => `${label} at ${targetPath} is not a directory`,
        'foreign-uid'  : () => `${label} at ${targetPath} is owned by UID ${check.stat.uid}, expected ${hostUid}`,
        'insecure-mode': () => `${label} '${targetPath}' must be mode 0600`
    };

    return conflictByCode[check.code]?.() ?? `${label} at ${targetPath} ${readErrorAction} (${check.error.message})`;
}

/**
 * @summary Reads a regular UTF-8 file after verifying non-symlink safety, owner UID, and optional `0600`
 * privacy via `inspectOwnedPath`, returning `{exists, ok, content, stat, code, error, conflict}`.
 * @param {String} filePath
 * @param {Object} fsModule
 * @param {Number|null} hostUid
 * @param {Object} [options={}]
 * @param {String} [options.label='file']
 * @param {Boolean} [options.requirePrivateMode=false]
 * @param {String} [options.readErrorAction='cannot be read']
 * @returns {Promise<{exists:Boolean, ok:Boolean, content:String|null, stat:Object|null, code:String|null, error:Error|null, conflict:String|null}>}
 */
export async function readOwnedFile(filePath, fsModule, hostUid, {
    label              = 'file',
    requirePrivateMode = false,
    readErrorAction    = 'cannot be read'
} = {}) {
    const check = await inspectOwnedPath(filePath, fsModule, {hostUid, type: 'file', requirePrivateMode});

    if (!check.ok) {
        return {
            ...check,
            content : null,
            conflict: check.exists ? formatOwnedPathConflict(check, filePath, hostUid, label, readErrorAction) : null
        };
    }

    try {
        return {
            ...check,
            content : await fsModule.readFile(filePath, 'utf8'),
            conflict: null
        };
    } catch (error) {
        const missing = error?.code === 'ENOENT';

        return {
            exists  : !missing,
            ok      : false,
            stat    : missing ? null : check.stat,
            code    : missing ? 'enoent' : 'read-error',
            error,
            content : null,
            conflict: missing ? null : `${label} at ${filePath} ${readErrorAction} (${error.message})`
        };
    }
}

async function readOwnedJson(filePath, fsModule, hostUid, label) {
    const read = await readOwnedFile(filePath, fsModule, hostUid, {label});

    if (!read.ok) {
        return {exists: read.exists, valid: false, value: null, conflict: read.conflict};
    }

    try {
        return {exists: true, valid: true, value: JSON.parse(read.content), conflict: null, stat: read.stat};
    } catch (error) {
        return {exists: true, valid: false, value: null, conflict: `${label} at ${filePath} cannot be read (${error.message})`};
    }
}

async function readOwnedPlist(plistPath, fsModule, hostUid) {
    const read = await readOwnedFile(plistPath, fsModule, hostUid, {label: 'LaunchAgent plist'});

    if (!read.ok) {
        return {exists: read.exists, valid: false, conflict: read.conflict};
    }

    try {
        const
            parsed      = parseLaunchAgentPlist(read.content, {allowComments: false}),
            declaration = extractReceiverDeclaration(parsed);

        return {exists: true, valid: true, xml: read.content, digest: contentDigest(read.content), declaration, conflict: null};
    } catch (error) {
        return {exists: true, valid: false, conflict: `LaunchAgent plist at ${plistPath} cannot be read (${error.message})`};
    }
}

async function inspectOwnedManifest(manifestPath, fsModule, hostUid) {
    const read = await readOwnedFile(manifestPath, fsModule, hostUid, {
        label             : 'wake manifest',
        requirePrivateMode: true,
        readErrorAction   : 'failed validation'
    });

    if (!read.ok) {
        return {exists: read.exists, valid: false, routeCount: 0, manifest: null, conflict: read.conflict};
    }

    try {
        const
            parsed      = JSON.parse(read.content),
            isColdEmpty = parsed?.schemaVersion === WAKE_RECEIVER_MANIFEST_SCHEMA_VERSION &&
                parsed.routes && typeof parsed.routes === 'object' && !Array.isArray(parsed.routes) &&
                Object.keys(parsed.routes).length === 0,
            manifest    = isColdEmpty ? parsed : await loadWakeReceiverManifest(manifestPath, {fsModule});

        return {exists: true, valid: true, routeCount: Object.keys(manifest.routes).length, manifest, conflict: null};
    } catch (error) {
        const missing = error?.code === 'ENOENT';

        return {
            exists    : !missing,
            valid     : false,
            routeCount: 0,
            manifest  : null,
            conflict  : missing ? null : `wake manifest at ${manifestPath} failed validation (${error.message})`
        };
    }
}

function custodyMatchesDeployment(custody, {hostUid, target, paths}) {
    if (!custody || custody.schemaVersion !== WAKE_RECEIVER_CUSTODY_SCHEMA_VERSION || custody.label !== WAKE_RECEIVER_LABEL) {
        return 'custody record has an unrecognized schema or label';
    }

    if (hostUid !== null && Number.isInteger(custody.ownerUid) && custody.ownerUid !== hostUid) {
        return `wake receiver custody belongs to UID ${custody.ownerUid}, current UID is ${hostUid}`;
    }

    if (!target?.planeId) {
        return 'target has no bound planeId to corroborate wake receiver custody';
    }

    if (custody.planeId !== target.planeId) {
        return `wake receiver custody belongs to plane '${custody.planeId}', expected '${target.planeId}'`;
    }

    if (target.dataRoot && custody.dataRoot && custody.dataRoot !== target.dataRoot) {
        return `wake receiver custody belongs to dataRoot '${custody.dataRoot}', expected '${target.dataRoot}'`;
    }

    if (custody.stateDir !== paths.wakeStateDir || custody.manifestPath !== paths.manifestPath) {
        return `wake receiver custody points to '${custody.stateDir}', expected '${paths.wakeStateDir}'`;
    }

    if (custody.plistPath && custody.plistPath !== paths.plistPath) {
        return `wake receiver custody points to plist '${custody.plistPath}', expected '${paths.plistPath}'`;
    }

    return null;
}

function matchesDeclarationFields(declaration, expected, {
    strictEndpoint = false,
    expectedGenDir = expected?.runtimeGeneration?.directory ?? null
} = {}) {
    if (!declaration || !expected || declaration.ambiguousFlags ||
        declaration.label !== WAKE_RECEIVER_LABEL ||
        declaration.entrypoint !== WAKE_RECEIVER_ENTRYPOINT ||
        !LOOPBACK_WAKE_HOSTS.has(declaration.host)) {
        return false;
    }

    const
        expectedStateDir = expected.stateDir !== undefined ? expected.stateDir : expected.wakeStateDir,
        matchesField     = (actual, target, strict = false) => strict ? actual === target : (!target || actual === target),
        matchesPort      = strictEndpoint
            ? declaration.port === expected.port
            : (!Number.isInteger(expected.port) || declaration.port === expected.port);

    return matchesField(declaration.manifestPath, expected.manifestPath, strictEndpoint) &&
        matchesField(declaration.stateDir, expectedStateDir, strictEndpoint) &&
        matchesField(declaration.host, expected.host, strictEndpoint) &&
        matchesPort &&
        matchesField(declaration.executable, expected.executable) &&
        matchesField(declaration.runtimeRoot, expected.runtimeRoot) &&
        (declaration.runtimeGenerationDir ?? null) === expectedGenDir;
}

function declarationMatchesTarget(declaration, paths) {
    if (!matchesDeclarationFields(declaration, paths, {strictEndpoint: true})) {
        return false;
    }

    // Target matching allows benign plist defaults (e.g. PATH) while rejecting unrequested execution overrides.
    const
        expectedExtra = normalizeEnvMap(paths.extraEnv),
        declaredEnv   = normalizeEnvMap(declaration.environment);

    for (const [key, value] of Object.entries(expectedExtra)) {
        if (declaredEnv[key] !== value) {
            return false;
        }
    }

    for (const key of Object.keys(declaredEnv)) {
        if (isExecutionOverrideEnvKey(key) && !Object.hasOwn(expectedExtra, key)) {
            return false;
        }
    }

    return true;
}

function declarationMatchesCustodySpec(declaration, digest, spec) {
    if (!matchesDeclarationFields(declaration, spec)) {
        return false;
    }

    if (spec.environment && typeof spec.environment === 'object' && !sameEnvMap(declaration.environment, spec.environment)) {
        return false;
    }

    return !spec.plistDigest || digest === spec.plistDigest;
}

function normalizeDeclarationSpec(spec) {
    if (!spec || typeof spec !== 'object') {
        return null;
    }

    return {
        executable          : spec.executable ?? null,
        runtimeRoot         : spec.runtimeRoot ?? null,
        manifestPath        : spec.manifestPath ?? null,
        stateDir            : spec.stateDir ?? spec.wakeStateDir ?? null,
        host                : spec.host ?? null,
        port                : Number.isInteger(spec.port) ? spec.port : null,
        runtimeGenerationDir: spec.runtimeGenerationDir ?? spec.runtimeGeneration?.directory ?? null,
        environment         : normalizeEnvMap(spec.environment)
    };
}

function supervisorEnvironmentMatches(supervisor, expectedEnv) {
    const
        loadedEnv       = supervisor.environment,
        loadedDefault   = supervisor.defaultEnvironment,
        loadedInherited = supervisor.inheritedEnvironment;

    if (!loadedEnv || typeof loadedEnv !== 'object' || Array.isArray(loadedEnv)) {
        return false;
    }

    if (loadedEnv.XPC_SERVICE_NAME !== undefined && loadedEnv.XPC_SERVICE_NAME !== WAKE_RECEIVER_LABEL) {
        return false;
    }

    const comparableEnv = {};

    for (const [key, value] of Object.entries(loadedEnv)) {
        if (!LAUNCHD_INTRINSIC_ENV_KEYS.has(key) || Object.hasOwn(expectedEnv, key)) {
            comparableEnv[key] = value;
        }
    }

    if (!sameEnvMap(comparableEnv, expectedEnv)) {
        return false;
    }

    for (const fallbackEnv of [loadedDefault, loadedInherited]) {
        if (!fallbackEnv || typeof fallbackEnv !== 'object' || Array.isArray(fallbackEnv)) {
            continue;
        }

        for (const [key, value] of Object.entries(fallbackEnv)) {
            if (isExecutionOverrideEnvKey(key) && !Object.hasOwn(loadedEnv, key) && expectedEnv[key] !== value) {
                return false;
            }
        }
    }

    return true;
}

function declarationMatchesLoadedSpec(loadedDecl, spec, supervisor) {
    return Boolean(loadedDecl.executable) &&
        Boolean(loadedDecl.runtimeRoot) &&
        Boolean(loadedDecl.manifestPath) &&
        Boolean(loadedDecl.stateDir) &&
        Number.isInteger(loadedDecl.port) &&
        matchesDeclarationFields(loadedDecl, spec, {expectedGenDir: spec.runtimeGenerationDir ?? null}) &&
        supervisorEnvironmentMatches(supervisor, spec.environment);
}

/**
 * @summary Verifies that a loaded `launchd` service matches the expected plist path, program binary,
 * working directory, receiver invocation arguments (`--manifest`, `--state-dir`, `--host`, `--port`,
 * `--neo-runtime-generation`), and effective launchd environment across `environment`, `default environment`,
 * and `inherited environment` (rejecting unmasked `NODE_OPTIONS` / preload overrides) against at least one
 * owned declaration spec before adopting, probing, or mutating supervision.
 * @param {Object|null} supervisor
 * @param {String} plistPath
 * @param {Object|Object[]} allowedSpecs
 * @returns {String|null}
 */
export function supervisorMatchesDeclaration(supervisor, plistPath, allowedSpecs) {
    if (!supervisor?.loaded) {
        return null;
    }

    if (!supervisor.plist || supervisor.plist !== plistPath) {
        return `loaded launchd service '${WAKE_RECEIVER_LABEL}' reports unproven or foreign plist '${supervisor.plist ?? '<missing>'}', expected '${plistPath}'`;
    }

    const
        specs           = (Array.isArray(allowedSpecs) ? allowedSpecs : [allowedSpecs]).map(normalizeDeclarationSpec).filter(Boolean),
        allowedPrograms = specs.map(spec => spec.executable).filter(Boolean);

    if (!supervisor.program || !allowedPrograms.includes(supervisor.program)) {
        return `loaded launchd service '${WAKE_RECEIVER_LABEL}' runs unproven or foreign program '${supervisor.program ?? '<missing>'}', expected '${allowedPrograms[0] ?? '<unknown>'}'`;
    }

    if (!Array.isArray(supervisor.arguments) || supervisor.arguments.length === 0 ||
        typeof supervisor.workingDirectory !== 'string' || supervisor.workingDirectory.length === 0) {
        return `loaded launchd service '${WAKE_RECEIVER_LABEL}' lacks proven working directory or receiver arguments`;
    }

    if (!supervisor.environment || typeof supervisor.environment !== 'object' || Array.isArray(supervisor.environment)) {
        return `loaded launchd service '${WAKE_RECEIVER_LABEL}' lacks proven launchd environment`;
    }

    const loadedDecl = extractReceiverDeclaration({
        Label           : WAKE_RECEIVER_LABEL,
        ProgramArguments: supervisor.arguments,
        WorkingDirectory: supervisor.workingDirectory
    });

    if (loadedDecl.ambiguousFlags || loadedDecl.entrypoint !== WAKE_RECEIVER_ENTRYPOINT ||
        !LOOPBACK_WAKE_HOSTS.has(loadedDecl.host) || loadedDecl.executable !== supervisor.program) {
        return `loaded launchd service '${WAKE_RECEIVER_LABEL}' declares unproven or foreign receiver arguments (${loadedDecl.entrypoint ?? '<missing>'})`;
    }

    if (!specs.some(spec => declarationMatchesLoadedSpec(loadedDecl, spec, supervisor))) {
        return `loaded launchd service '${WAKE_RECEIVER_LABEL}' runs foreign or mismatched receiver declaration or environment (runtime '${loadedDecl.runtimeRoot ?? '<missing>'}', stateDir '${loadedDecl.stateDir ?? '<missing>'}', manifest '${loadedDecl.manifestPath ?? '<missing>'}')`;
    }

    return null;
}

async function corroborateLegacyDeployment({manifest, paths, target, fsModule, hostUid}) {
    if (!target?.planeId) {
        return 'target has no bound planeId to corroborate legacy wake receiver';
    }

    if (!paths.envFile || !paths.stateRoot) {
        return 'deployment layout lacks envFile or stateRoot for legacy wake corroboration';
    }

    const envRead = await readOwnedFile(paths.envFile, fsModule, hostUid, {label: 'env carrier'});

    if (!envRead.ok) {
        const envErrors = {
            symlink      : () => `refusing symbolic link for env carrier '${paths.envFile}' during legacy corroboration`,
            'not-file'   : () => `env carrier '${paths.envFile}' is not a regular file`,
            'foreign-uid': () => `env carrier '${paths.envFile}' is owned by UID ${envRead.stat.uid}, expected ${hostUid}`
        };

        return envErrors[envRead.code]?.()
            ?? `legacy wake receiver requires env carrier at ${paths.envFile} for deployment corroboration (${envRead.error.message})`;
    }

    const
        readEnv = key => envRead.content.match(new RegExp(`^${key}=(.+)$`, 'm'))?.[1]?.trim() ?? null,
        planeId = readEnv('NEO_PLANE_ID');

    if (planeId !== target.planeId) {
        return `env carrier binds plane '${planeId ?? '<missing>'}', expected '${target.planeId}'`;
    }

    const dataRoot = readEnv('NEO_PLANE_DATA_ROOT');

    if (target.dataRoot && dataRoot !== target.dataRoot) {
        return `env carrier binds dataRoot '${dataRoot ?? '<missing>'}', expected '${target.dataRoot}'`;
    }

    const
        recordsHostDir     = readEnv('NEO_WAKE_RECEIVER_RECORDS_HOST_DIR'),
        expectedRecordsDir = path.join(paths.wakeStateDir, 'records');

    if (recordsHostDir && recordsHostDir !== expectedRecordsDir) {
        return `env carrier binds records directory '${recordsHostDir}', expected '${expectedRecordsDir}'`;
    }

    const entries = Object.entries(manifest?.routes ?? {});

    if (entries.length === 0) {
        return `legacy manifest at ${paths.manifestPath} has no signed seat routes`;
    }

    const normalizedStateRoot = path.normalize(paths.stateRoot);

    const assertOwnedSeatDir = async (subscriptionId, candidatePath, roleLabel) => {
        if (typeof candidatePath !== 'string' || !path.isAbsolute(candidatePath)) {
            return `legacy wake route '${subscriptionId}' carries no deployment-corroborated ${roleLabel} under '${paths.stateRoot}'`;
        }

        const normalizedSeat = path.normalize(candidatePath);

        if (normalizedSeat === normalizedStateRoot || !normalizedSeat.startsWith(`${normalizedStateRoot}${path.sep}`)) {
            return `legacy wake route '${subscriptionId}' ${roleLabel} points to '${normalizedSeat}', outside deployment state root '${normalizedStateRoot}'`;
        }

        const seatCheck = await inspectOwnedPath(normalizedSeat, fsModule, {hostUid, type: 'dir'});

        if (!seatCheck.ok) {
            const seatErrors = {
                enoent       : () => `legacy wake route '${subscriptionId}' references missing seat directory '${normalizedSeat}'`,
                symlink      : () => `legacy wake route '${subscriptionId}' references symbolic link '${normalizedSeat}'`,
                'not-dir'    : () => `legacy wake route '${subscriptionId}' seat target '${normalizedSeat}' is not a directory`,
                'foreign-uid': () => `legacy wake route '${subscriptionId}' seat directory '${normalizedSeat}' is owned by UID ${seatCheck.stat.uid}, expected ${hostUid}`
            };

            return seatErrors[seatCheck.code]?.()
                ?? `legacy wake route '${subscriptionId}' cannot inspect '${normalizedSeat}' (${seatCheck.error.message})`;
        }

        return null;
    };

    for (const [subscriptionId, route] of entries) {
        const
            meta    = route?.harnessTargetMetadata ?? {},
            adapter = meta.adapter ?? 'osascript';

        if (adapter !== 'primary-session' && adapter !== 'osascript') {
            return `legacy wake route '${subscriptionId}' uses unsupported adapter '${adapter}' for legacy corroboration`;
        }

        // Only instanceAddress + addressType drive osascript delivery; ignore unused primarySession fields.
        const
            homeError = adapter === 'primary-session'
                ? await assertOwnedSeatDir(subscriptionId, route?.adapterConfig?.primarySession?.instanceHome, 'primarySession.instanceHome')
                : null,
            addrError = homeError ?? await assertOwnedSeatDir(subscriptionId, meta.addressType === 'userDataDir' ? meta.instanceAddress : null, 'userDataDir instanceAddress');

        if (addrError) {
            return addrError;
        }
    }

    return null;
}

/**
 * @summary Comprehensive inspection of LaunchAgent plist, custody sidecar, manifest routes, `launchd` state,
 * and live `/wake` HTTP listener to drive both read-only observers and guarded writes. Foreign/tampered
 * services and declarations are rejected before probing declared foreign endpoints or issuing supervisor mutations.
 * @param {Object} options
 * @param {Object} options.paths
 * @param {Object} options.target
 * @param {Object} options.host
 * @param {Function} options.inspectSupervisor
 * @param {Function} options.defaultProbeListener
 * @returns {Promise<Object>}
 */
export async function inspectWakeSetupState({paths, target, host, inspectSupervisor, defaultProbeListener}) {
    const
        fsModule = host.fsModule,
        hostUid  = resolveHostUid(host),
        probeFn  = host.probeWakeListener ?? defaultProbeListener;

    for (const candidate of [paths.wakeStateDir, paths.plistPath ? path.dirname(paths.plistPath) : null]) {
        if (!candidate) {
            continue;
        }

        const check = await inspectOwnedPath(candidate, fsModule, {hostUid});

        if (check.exists && !check.ok) {
            return {
                kind    : 'conflict',
                owned   : false,
                conflict: check.code === 'symlink'
                    ? `refusing symbolic link at ${candidate}`
                    : check.code === 'foreign-uid'
                        ? `refusing foreign ownership on '${candidate}' (uid ${check.stat.uid}, expected ${hostUid})`
                        : `${candidate} cannot be inspected (${check.error.message})`
            };
        }
    }

    const
        custodyRead   = await readOwnedJson(paths.custodyPath, fsModule, hostUid, 'wake setup custody'),
        manifestCheck = await inspectOwnedManifest(paths.manifestPath, fsModule, hostUid),
        plistRead     = await readOwnedPlist(paths.plistPath, fsModule, hostUid),
        readConflict  = custodyRead.conflict ?? manifestCheck.conflict ?? plistRead.conflict;

    if (readConflict) {
        return {kind: 'conflict', owned: false, conflict: readConflict};
    }

    const supervisor = await inspectSupervisor(host, hostUid);

    if (supervisor.queryError) {
        return {kind: 'conflict', owned: false, conflict: `failed querying launchd for ${WAKE_RECEIVER_LABEL}: ${supervisor.queryError}`};
    }

    const
        envelope = (kind, owned, extra = {}) => ({kind, owned, ...extra, supervisor, plistRead, manifestCheck, custodyRead}),
        conflict = (reason, owned = false) => envelope('conflict', owned, {conflict: reason});

    if (custodyRead.exists) {
        const
            custody      = custodyRead.value,
            custodyError = custodyMatchesDeployment(custody, {hostUid, target, paths});

        if (custodyError) {
            return conflict(custodyError);
        }

        if (plistRead.exists) {
            const
                d          = plistRead.declaration,
                prevOwned  = custody.installState === 'installing' && custody.previousOwned ? custody.previousOwned : null,
                matchesOwn = declarationMatchesCustodySpec(d, plistRead.digest, custody) || (
                    Boolean(prevOwned) &&
                    declarationMatchesCustodySpec(d, plistRead.digest, {...prevOwned, manifestPath: custody.manifestPath, stateDir: custody.stateDir})
                );

            if (!matchesOwn) {
                return conflict(`LaunchAgent at ${paths.plistPath} diverges from owned custody record (${custody.plistDigest ?? '<missing>'} vs ${plistRead.digest})`);
            }

            const
                allowedSpecs = prevOwned
                    ? [d, {
                        ...prevOwned,
                        manifestPath: prevOwned.manifestPath ?? custody.manifestPath,
                        stateDir    : prevOwned.stateDir ?? custody.stateDir,
                        environment : prevOwned.environment ?? d.environment
                    }]
                    : [d],
                supervisorError = supervisorMatchesDeclaration(supervisor, paths.plistPath, allowedSpecs);

            if (supervisorError) {
                return conflict(supervisorError);
            }

            const
                activeListener  = await probeFn({host: d.host, port: d.port}),
                desiredListener = (d.host === paths.host && d.port === paths.port)
                    ? activeListener
                    : await probeFn({host: paths.host, port: paths.port});

            if (!declarationMatchesTarget(d, paths)) {
                const endpointMoved = d.host !== paths.host || d.port !== paths.port;

                if (endpointMoved && desiredListener.listening) {
                    return conflict(desiredListener.reason ?? `target endpoint ${paths.host}:${paths.port} is already occupied`, true);
                }

                if (!endpointMoved && activeListener.listening && !activeListener.wakeReceiver) {
                    return conflict(activeListener.reason ?? `foreign listener occupies ${d.host}:${d.port}`, true);
                }

                return envelope('owned-upgrade', true, {endpointMoved, activeListener, desiredListener});
            }

            if (!supervisor.loaded || !supervisor.running || !activeListener.wakeReceiver) {
                if (activeListener.listening && !activeListener.wakeReceiver) {
                    return conflict(activeListener.reason ?? `foreign listener occupies ${d.host}:${d.port}`, true);
                }

                return envelope('owned-stopped', true, {activeListener});
            }

            return envelope(custody.installState === 'installing' ? 'owned-installing-ready' : 'owned-running', true, {activeListener});
        }

        if (supervisor.loaded) {
            return conflict(`loaded launchd service '${WAKE_RECEIVER_LABEL}' exists without owned plist '${paths.plistPath}'`);
        }

        const desiredListener = await probeFn({host: paths.host, port: paths.port});

        if (desiredListener.listening) {
            return conflict(desiredListener.reason ?? `port ${paths.host}:${paths.port} is already occupied before wake receiver bootstrap`, true);
        }

        return envelope('owned-absent', true, {desiredListener});
    }

    // No custody sidecar: either clean absent host, corroborated legacy install, or an unproven/foreign service.
    if (!plistRead.exists && !supervisor.loaded) {
        const desiredListener = await probeFn({host: paths.host, port: paths.port});

        if (desiredListener.listening) {
            return conflict(desiredListener.reason ?? `foreign listener already occupies ${paths.host}:${paths.port}`);
        }

        return envelope('absent', false, {desiredListener});
    }

    if (!plistRead.exists && supervisor.loaded) {
        return conflict(`foreign launchd service '${WAKE_RECEIVER_LABEL}' is loaded without an owned LaunchAgent plist at ${paths.plistPath}`);
    }

    const d = plistRead.declaration;

    // Corroborate plist target, supervisor program/plist, manifest validation, and deployment/routes BEFORE HTTP probing.
    if (!declarationMatchesTarget(d, paths)) {
        return conflict(`foreign LaunchAgent '${WAKE_RECEIVER_LABEL}' at ${paths.plistPath} declares non-matching runtime, stateDir, or endpoint`);
    }

    if (!supervisor.loaded || !supervisor.running) {
        return conflict(`uncorroborated legacy LaunchAgent '${WAKE_RECEIVER_LABEL}' at ${paths.plistPath} is stopped or lacks custody proof`);
    }

    const supervisorError = supervisorMatchesDeclaration(supervisor, paths.plistPath, d);

    if (supervisorError) {
        return conflict(supervisorError);
    }

    if (!manifestCheck.exists || manifestCheck.routeCount === 0) {
        return conflict(`uncorroborated legacy LaunchAgent at ${paths.plistPath} has no signed seat routes in ${paths.manifestPath}; refusing automatic takeover`);
    }

    const legacyError = await corroborateLegacyDeployment({manifest: manifestCheck.manifest, paths, target, fsModule, hostUid});

    if (legacyError) {
        return conflict(legacyError);
    }

    const activeListener = await probeFn({host: paths.host, port: paths.port});

    if (!activeListener.wakeReceiver) {
        return conflict(activeListener.reason ?? `uncorroborated legacy LaunchAgent at ${paths.plistPath} is not answering on ${paths.host}:${paths.port}`);
    }

    return envelope('corroborated-legacy', false, {activeListener});
}

/**
 * @summary Atomically persists the setup custody sidecar (`0600`) binding the managed wake receiver
 * installation to UID, deployment `planeId`/`dataRoot`, plist digest, executable/runtime generation,
 * and lifecycle `installState` (`'installing'` | `'active'`).
 * @param {Object} options
 * @param {String} options.custodyPath
 * @param {Number|null} options.hostUid
 * @param {Object} options.target
 * @param {Object} options.paths
 * @param {String} options.plistDigest
 * @param {String} options.adoptedFrom
 * @param {String} [options.installState='active']
 * @param {Object|null} [options.previousOwned=null]
 * @param {Object} options.host
 * @returns {Promise<void>}
 */
export function writeCustodyRecord({
    custodyPath,
    hostUid,
    target,
    paths,
    plistDigest,
    environment = null,
    adoptedFrom,
    installState = 'active',
    previousOwned = null,
    host
}) {
    const custody = {
        schemaVersion    : WAKE_RECEIVER_CUSTODY_SCHEMA_VERSION,
        label            : WAKE_RECEIVER_LABEL,
        ownerUid         : hostUid,
        planeId          : target.planeId,
        dataRoot         : target.dataRoot ?? null,
        plistPath        : paths.plistPath,
        manifestPath     : paths.manifestPath,
        stateDir         : paths.wakeStateDir,
        host             : paths.host,
        port             : paths.port,
        executable       : paths.executable,
        runtimeRoot      : paths.runtimeRoot,
        runtimeGeneration: paths.runtimeGeneration,
        environment      : environment ? normalizeEnvMap(environment) : null,
        plistDigest,
        installState,
        ...(previousOwned ? {previousOwned} : {}),
        adoptedFrom,
        updatedAt        : new Date(host.now()).toISOString()
    };

    return host.fsModule.mkdir(path.dirname(custodyPath), {recursive: true, mode: PRIVATE_DIR_MODE})
        .then(() => writeFileAtomic(custodyPath, `${JSON.stringify(custody, null, 2)}\n`, {mode: PRIVATE_FILE_MODE, fsModule: host.fsModule}));
}

/**
 * @summary Extracts the comparable prior-generation declaration fields from an active custody record
 * so interrupted upgrades can distinguish their previous owned binary/digest from foreign services.
 * @param {Object|null} custody
 * @returns {Object|null}
 */
export function summarizeOwnedCustodySpec(custody) {
    if (!custody) {
        return null;
    }

    return {
        plistDigest      : custody.plistDigest ?? null,
        executable       : custody.executable ?? null,
        runtimeRoot      : custody.runtimeRoot ?? null,
        runtimeGeneration: custody.runtimeGeneration ?? null,
        manifestPath     : custody.manifestPath ?? null,
        stateDir         : custody.stateDir ?? null,
        host             : custody.host ?? null,
        port             : custody.port ?? null,
        environment      : custody.environment ?? null
    };
}
