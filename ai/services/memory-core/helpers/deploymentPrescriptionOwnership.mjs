import {createHash} from 'node:crypto';
import path         from 'node:path';

import {knobEnvBindings, RECOVERY_KNOBS} from './recoveryKnobRegistry.mjs';

/**
 * @module ai/services/memory-core/helpers/deploymentPrescriptionOwnership
 * @summary Carrier-bound ownership ledger, write-ahead crash recovery, quote-aware Compose env
 * statement scanning, and pre-sidecar upgrade evidence recovery for deployment prescriptions.
 *
 * This module has no Neo or AiConfig bootstrap. It runs beside the host-side materializer so
 * carrier-ownership transitions stay recoverable across the two atomic writes (`active.env` and
 * `active.env.delivered.json`) and upgrades from pre-sidecar deployments fail closed whenever
 * existing deployment-owned keys lack exact digest-matched delivery evidence.
 */

export const
    OWNERSHIP_SCHEMA_VERSION    = 1,
    DELIVERED_RECORD_TYPE       = 'deployment-prescription-delivered',
    MATERIALIZATION_RECORD_TYPE = 'deployment-prescription-materialization',
    RECEIPT_RECORD_TYPE         = 'deployment-prescription-delivery-receipt',
    SHA256_PATTERN              = /^[0-9a-f]{64}$/;

const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * @summary Creates a stable SHA-256 hex digest for exact carrier-byte provenance.
 * @param {String} content
 * @returns {String}
 */
export function digestContent(content) {
    return createHash('sha256').update(content).digest('hex')
}

/**
 * @summary Returns the carrier-bound sidecar path tracking exact ledger-delivered env values.
 * @param {String} envPath
 * @returns {String}
 */
export function deliveredSidecarPath(envPath) {
    return `${envPath}.delivered.json`
}

/**
 * @summary Captures enough file metadata to distinguish an untouched pre-write carrier from a
 * carrier rewritten during materialization and later edited back to identical bytes.
 * @param {Object} stat
 * @returns {Object}
 */
export function carrierStatIdentity(stat) {
    return {
        dev    : stat.dev,
        ino    : stat.ino,
        mode   : stat.mode,
        size   : stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs
    }
}

/**
 * @summary Locates the end of one quoted Compose value without expanding it. An escaped quote
 * belongs to the value, as do line breaks and any apparent assignments before the closing quote.
 * @param {String} content
 * @param {Number} start Index immediately after the opening quote.
 * @param {String} quote
 * @returns {Number} First offset after the closing quote.
 * @private
 */
function quotedValueEnd(content, start, quote) {
    for (let i = start; i < content.length; i++) {
        if (content[i] === quote) return i + 1;
        if (content[i] === '\\') i++
    }

    throw new Error('Unterminated quoted value in deployment environment')
}

/**
 * @summary Splits Compose env content into top-level statements using quote-aware boundaries so
 * assignment-like lines inside quoted values are never misread as standalone keys.
 * @param {String} content
 * @returns {Array<{statement: String, key: String|null}>}
 */
export function scanEnvironmentStatements(content) {
    const
        assignment = /[^\S\r\n]*(?:export[^\S\r\n]+)?([^\s#:=]+)[^\S\r\n]*[:=][^\S\r\n]*(["']?)/y,
        line       = /[^\r\n]*(?:\r\n?|\n|$)/y,
        statements = [],
        tail       = /[^\S\r\n]*(?:#[^\r\n]*)?(?:\r\n?|\n|$)/y;

    let offset = 0;

    while (offset < content.length) {
        assignment.lastIndex = offset;
        const match = assignment.exec(content),
              quote = match?.[2];
        let end;

        if (quote) {
            end = quotedValueEnd(content, assignment.lastIndex, quote);
            tail.lastIndex = end;
            if (tail.test(content)) end = tail.lastIndex
        } else {
            line.lastIndex = offset;
            line.test(content);
            end = line.lastIndex
        }

        statements.push({statement: content.slice(offset, end), key: match?.[1] ?? null});
        offset = end
    }

    return statements
}

/**
 * @summary Collects top-level deployment-owned statements grouped by key using quote-aware parsing.
 * @param {String} content
 * @param {Set<String>} ownedKeys
 * @returns {Map<String, String[]>}
 */
export function extractOwnedStatements(content, ownedKeys) {
    const byKey = new Map();

    for (const {statement, key} of scanEnvironmentStatements(content)) {
        if (!key || !ownedKeys.has(key)) continue;

        const trimmed = statement.replace(/(?:\r\n?|\n)$/, '');

        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(trimmed)
    }

    return byKey
}

/**
 * @summary Compares two carrier stat identities field by field.
 * @param {Object|null} left
 * @param {Object|null} right
 * @returns {Boolean}
 * @private
 */
function sameCarrierStat(left, right) {
    if (!left || !right) return false;

    return left.dev === right.dev
        && left.ino === right.ino
        && left.mode === right.mode
        && left.size === right.size
        && left.mtimeMs === right.mtimeMs
        && left.ctimeMs === right.ctimeMs
}

/**
 * @summary Sorts and normalizes a delivered key/value map.
 * @param {Object<String, String|Number>} entries
 * @returns {Object<String, String>}
 */
export function sortDeliveredMap(entries) {
    return Object.fromEntries(
        Object.entries(entries ?? {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => [key, String(value)])
    )
}

/**
 * @summary Validates a carrier-bound delivered-values map into a deterministically sorted object.
 * @param {*} value
 * @param {String} label
 * @returns {Object<String, String>}
 * @private
 */
function parseDeliveredMap(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`delivered ownership sidecar has malformed ${label}; refusing to guess carrier ownership`)
    }

    const delivered = {};

    for (const [key, entry] of Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) {
        if (!ENV_KEY_PATTERN.test(key) || typeof entry !== 'string' || !entry.length || /[\r\n]/.test(entry)) {
            throw new Error(`delivered ownership sidecar carries invalid entry for '${key}'`)
        }

        delivered[key] = entry
    }

    return delivered
}

/**
 * @summary Validates an optional carrier stat identity stored in the ownership sidecar.
 * @param {*} value
 * @param {String} label
 * @returns {Object|null}
 * @private
 */
function parseCarrierStat(value, label) {
    if (value === null || value === undefined) return null;

    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`delivered ownership sidecar has malformed ${label}`)
    }

    const stat = {};

    for (const key of ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs']) {
        if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) {
            throw new Error(`delivered ownership sidecar has invalid ${label}.${key}`)
        }

        stat[key] = value[key]
    }

    return stat
}

/**
 * @summary Reads an optional UTF-8 file, distinguishing absence from every other I/O failure.
 * @param {String} filePath
 * @param {Object} fsModule
 * @returns {Promise<String|null>}
 * @private
 */
async function readOptionalFile(filePath, fsModule) {
    try {
        return await fsModule.readFile(filePath, 'utf8')
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error
    }
}

/**
 * @summary Reads and validates the carrier-bound delivered-ownership sidecar, failing closed if malformed.
 * @param {String} envPath
 * @param {Object} fsModule
 * @returns {Promise<Object|null>} Validated sidecar record, or `null` when absent.
 */
export async function readDeliveredSidecar(envPath, fsModule) {
    const raw = await readOptionalFile(deliveredSidecarPath(envPath), fsModule);

    if (raw === null) return null;

    let parsed;

    try {
        parsed = JSON.parse(raw)
    } catch (cause) {
        throw new Error(`delivered ownership sidecar is malformed JSON: ${cause.message}`)
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.schemaVersion !== OWNERSHIP_SCHEMA_VERSION
        || parsed.recordType !== DELIVERED_RECORD_TYPE) {
        throw new Error('delivered ownership sidecar is malformed; refusing to guess carrier ownership')
    }

    const delivered = parseDeliveredMap(parsed.delivered, 'delivered');
    let   pending   = null;

    if (parsed.pending !== null) {
        if (!parsed.pending || typeof parsed.pending !== 'object' || Array.isArray(parsed.pending)
            || !SHA256_PATTERN.test(parsed.pending.carrierDigest ?? '')) {
            throw new Error('delivered ownership sidecar has malformed pending transition')
        }

        pending = {
            carrierDigest: parsed.pending.carrierDigest,
            delivered    : parseDeliveredMap(parsed.pending.delivered, 'pending.delivered')
        }
    }

    const hasValidDigest = SHA256_PATTERN.test(parsed.carrierDigest ?? '');

    if (pending === null && !hasValidDigest) {
        throw new Error('delivered ownership sidecar is missing a valid carrierDigest')
    }

    if (pending !== null && parsed.carrierDigest !== null && !hasValidDigest) {
        throw new Error('delivered ownership sidecar has an invalid pre-write carrierDigest')
    }

    const carrierStat = parseCarrierStat(parsed.carrierStat, 'carrierStat');

    if (pending !== null && parsed.carrierDigest === null && carrierStat !== null) {
        throw new Error('delivered ownership sidecar carries carrierStat for an absent pre-write carrier')
    }

    if (pending !== null && parsed.carrierDigest !== null && carrierStat === null) {
        throw new Error('delivered ownership sidecar is missing carrierStat for a pending transition')
    }

    return {
        carrierDigest: parsed.carrierDigest,
        carrierStat,
        delivered,
        pending
    }
}

/**
 * @summary Builds the write-ahead ownership sidecar record written before mutating `active.env`.
 * @param {Object} options
 * @param {String|null} options.previousCarrierDigest
 * @param {Object|null} options.previousCarrierStat
 * @param {Object<String, String>} options.priorDelivered
 * @param {String} options.nextCarrierDigest
 * @param {Object<String, String>} options.nextDelivered
 * @returns {Object}
 */
export function buildWriteAheadSidecarRecord({
    previousCarrierDigest,
    previousCarrierStat,
    priorDelivered,
    nextCarrierDigest,
    nextDelivered
}) {
    return {
        schemaVersion: OWNERSHIP_SCHEMA_VERSION,
        recordType   : DELIVERED_RECORD_TYPE,
        carrierDigest: previousCarrierDigest,
        carrierStat  : previousCarrierStat,
        delivered    : sortDeliveredMap(priorDelivered),
        pending      : {
            carrierDigest: nextCarrierDigest,
            delivered    : sortDeliveredMap(nextDelivered)
        }
    }
}

/**
 * @summary Builds the finalized ownership sidecar record written after `active.env` is committed.
 * @param {Object} options
 * @param {String} options.carrierDigest
 * @param {Object|null} options.carrierStat
 * @param {Object<String, String>} options.delivered
 * @returns {Object}
 */
export function buildFinalizedSidecarRecord({carrierDigest, carrierStat, delivered}) {
    return {
        schemaVersion: OWNERSHIP_SCHEMA_VERSION,
        recordType   : DELIVERED_RECORD_TYPE,
        carrierDigest,
        carrierStat,
        delivered    : sortDeliveredMap(delivered),
        pending      : null
    }
}

/**
 * @summary Lists entries inside one optional directory without throwing on absence.
 * @param {String} dirPath
 * @param {Object} fsModule
 * @returns {Promise<Array<{name: String, isDir: Boolean, fullPath: String}>>}
 * @private
 */
async function listOptionalDirEntries(dirPath, fsModule) {
    try {
        const entries = await fsModule.readdir(dirPath, {withFileTypes: true});

        return entries.map(entry => ({
            name    : entry.name,
            isDir   : typeof entry.isDirectory === 'function' && entry.isDirectory(),
            fullPath: path.join(dirPath, entry.name)
        }))
    } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
        throw error
    }
}

/**
 * @summary Collects candidate pre-sidecar materialization state and delivery receipt files beside
 * the persistent carrier and its `runs/<runId>/` subdirectories.
 * @param {String} envPath
 * @param {String} resolvedStatePath
 * @param {Object} fsModule
 * @returns {Promise<String[]>} Sorted unique absolute JSON file paths.
 * @private
 */
async function collectPreSidecarEvidenceFiles(envPath, resolvedStatePath, fsModule) {
    const
        sidecarAbs  = path.resolve(deliveredSidecarPath(envPath)),
        envDir      = path.dirname(path.resolve(envPath)),
        stateAbs    = path.resolve(resolvedStatePath),
        stateDir    = path.dirname(stateAbs),
        candidates  = new Set([stateAbs]),
        scanJsonDir = async dirPath => {
            for (const entry of await listOptionalDirEntries(dirPath, fsModule)) {
                if (!entry.isDir && entry.name.endsWith('.json')) {
                    const resolved = path.resolve(entry.fullPath);

                    if (resolved !== sidecarAbs) candidates.add(resolved)
                }
            }
        },
        scanRunsRoot = async runsRoot => {
            for (const entry of await listOptionalDirEntries(runsRoot, fsModule)) {
                if (entry.isDir) await scanJsonDir(entry.fullPath)
            }
        };

    await scanJsonDir(envDir);
    await scanRunsRoot(path.join(envDir, 'runs'));

    if (stateDir !== envDir) {
        await scanJsonDir(stateDir);
        const stateParent = path.dirname(stateDir);

        if (path.basename(stateParent) === 'runs') {
            await scanRunsRoot(stateParent)
        }
    }

    return [...candidates].sort()
}

/**
 * @summary Derives the sorted env keys proven delivered by one pre-sidecar state or receipt record.
 * @param {Object} artifact
 * @returns {String[]|null} Sorted env keys, or `null` when an entry names an unknown/non-deployed knob.
 * @private
 */
function artifactDeliveredKeys(artifact) {
    const keys = new Set();

    for (const entry of artifact.activePrescriptions) {
        const knob       = entry?.knob,
              descriptor = typeof knob === 'string' ? RECOVERY_KNOBS[knob] : null;

        if (!descriptor || typeof descriptor.serviceKey !== 'string' || !descriptor.serviceKey) {
            return null
        }

        for (const binding of knobEnvBindings(knob)) {
            keys.add(binding.env)
        }
    }

    return [...keys].sort()
}

/**
 * @summary Builds the deterministic JSON payload an operator can seed into `active.env.delivered.json`
 * to claim existing carrier lines as operator overrides.
 * @param {String} currentDigest
 * @returns {String}
 * @private
 */
function operatorSeedPayload(currentDigest) {
    return JSON.stringify({
        schemaVersion: OWNERSHIP_SCHEMA_VERSION,
        recordType   : DELIVERED_RECORD_TYPE,
        carrierDigest: currentDigest,
        delivered    : {},
        pending      : null
    })
}

/**
 * @summary Recovers prior ledger-delivered ownership for a pre-sidecar carrier using exact
 * digest-matched materialization state or delivery receipts, failing closed when ownership is
 * ambiguous so retired values are never silently kept and operator values are never blindly stripped.
 * @param {Object} options
 * @param {String} options.envPath
 * @param {String} options.resolvedStatePath
 * @param {String} options.currentDigest
 * @param {Map<String, String[]>} options.ownedStatements
 * @param {String[]} options.unreplacedKeys
 * @param {Set<String>} options.replacedKeys
 * @param {Object} options.fsModule
 * @returns {Promise<Object<String, String>>}
 * @private
 */
async function recoverPreSidecarOwnership({
    envPath,
    resolvedStatePath,
    currentDigest,
    ownedStatements,
    unreplacedKeys,
    replacedKeys,
    fsModule
}) {
    const
        sidecarPath = deliveredSidecarPath(envPath),
        seedPayload = operatorSeedPayload(currentDigest),
        files       = await collectPreSidecarEvidenceFiles(envPath, resolvedStatePath, fsModule),
        matchedSets = [];

    for (const filePath of files) {
        let raw;

        try {
            raw = await readOptionalFile(filePath, fsModule)
        } catch (error) {
            if (error?.code === 'EISDIR') continue;
            throw error
        }

        if (raw === null) continue;

        let parsed;

        try {
            parsed = JSON.parse(raw)
        } catch {
            continue
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
            || parsed.schemaVersion !== OWNERSHIP_SCHEMA_VERSION
            || (parsed.recordType !== MATERIALIZATION_RECORD_TYPE && parsed.recordType !== RECEIPT_RECORD_TYPE)
            || parsed.materializedDigest !== currentDigest
            || !Array.isArray(parsed.activePrescriptions)) {
            continue
        }

        const keys = artifactDeliveredKeys(parsed);

        if (keys === null) {
            throw new Error(
                `ambiguous pre-sidecar carrier ownership for ${unreplacedKeys.join(', ')}: ` +
                `digest-matched evidence at ${filePath} references an unrecognized recovery knob. ` +
                `Remove retired key(s) from ${envPath} to restore Compose defaults, or seed ${sidecarPath} ` +
                `with ${seedPayload} to preserve them as operator overrides.`
            )
        }

        matchedSets.push({filePath, keys})
    }

    if (matchedSets.length === 0) {
        throw new Error(
            `ambiguous pre-sidecar carrier ownership for ${unreplacedKeys.join(', ')}: ${sidecarPath} is absent ` +
            `and no digest-matched materialization state or delivery receipt exists for carrier digest ${currentDigest}. ` +
            `Remove retired key(s) from ${envPath} to restore Compose defaults, or seed ${sidecarPath} ` +
            `with ${seedPayload} to preserve them as operator overrides.`
        )
    }

    const expectedKeyList = JSON.stringify(matchedSets[0].keys);

    if (matchedSets.some(entry => JSON.stringify(entry.keys) !== expectedKeyList)) {
        throw new Error(
            `conflicting pre-sidecar delivery evidence for carrier digest ${currentDigest}. ` +
            `Remove retired key(s) from ${envPath} to restore Compose defaults, or seed ${sidecarPath} ` +
            `with ${seedPayload} to preserve them as operator overrides.`
        )
    }

    const recovered = {};

    for (const key of matchedSets[0].keys) {
        if (replacedKeys.has(key)) continue;

        const statements = ownedStatements.get(key) ?? [],
              canonical  = statements.length === 1 ? new RegExp(`^${key}=([0-9]+(?:\\.[0-9]+)?)$`).exec(statements[0]) : null,
              numeric    = canonical ? Number(canonical[1]) : NaN;

        if (!canonical || !Number.isFinite(numeric) || numeric <= 0) {
            throw new Error(
                `ambiguous pre-sidecar carrier ownership for ${key}: digest-matched evidence claims ${key} ` +
                `was delivered, but ${envPath} does not carry one canonical numeric assignment. ` +
                `Remove retired key(s) from ${envPath} to restore Compose defaults, or seed ${sidecarPath} ` +
                `with ${seedPayload} to preserve them as operator overrides.`
            )
        }

        recovered[key] = canonical[1]
    }

    return recovered
}

/**
 * @summary Resolves which deployment-owned lines in the persistent carrier were delivered by a
 * prior materialization, recovering interrupted write-ahead transitions and pre-sidecar deliveries
 * while failing closed on ambiguous states and preventing stale sidecars from stripping fresh
 * regular `.env` adoptions.
 * @param {Object} options
 * @param {String} options.envPath
 * @param {String} options.resolvedStatePath
 * @param {String|null} options.persistentContent
 * @param {Object|null} options.persistentStat
 * @param {Object|null} options.sidecar
 * @param {Set<String>} options.ownedKeys
 * @param {Set<String>} options.replacedKeys
 * @param {Object} options.fsModule
 * @returns {Promise<Object<String, String>>}
 */
export async function resolvePriorDeliveredOwnership({
    envPath,
    resolvedStatePath,
    persistentContent,
    persistentStat,
    sidecar,
    ownedKeys,
    replacedKeys,
    fsModule
}) {
    // Fresh adoption or an absent carrier cannot inherit removal authority from a stale sidecar
    // belonging to a previously moved-aside carrier.
    if (persistentContent === null) return {};

    const currentDigest = digestContent(persistentContent);

    if (sidecar !== null) {
        if (sidecar.pending === null) return sidecar.delivered;

        if (sidecar.pending.carrierDigest === sidecar.carrierDigest
            && JSON.stringify(sidecar.pending.delivered) !== JSON.stringify(sidecar.delivered)) {
            throw new Error(
                `ambiguous interrupted carrier ownership: ${deliveredSidecarPath(envPath)} has a pending ` +
                `transition with identical source and target digests (${currentDigest}) and conflicting delivered maps`
            )
        }

        if (currentDigest === sidecar.pending.carrierDigest) {
            return sidecar.pending.delivered
        }

        if (sidecar.carrierDigest !== null
            && currentDigest === sidecar.carrierDigest
            && sameCarrierStat(persistentStat, sidecar.carrierStat)) {
            return sidecar.delivered
        }

        const sidecarPath = deliveredSidecarPath(envPath);

        throw new Error(
            `ambiguous interrupted carrier ownership: ${sidecarPath} has an unfinished pending transition ` +
            `(${sidecar.carrierDigest ?? 'absent'} -> ${sidecar.pending.carrierDigest}), but ${envPath} ` +
            `(digest ${currentDigest}) matches neither the untouched pre-write carrier nor the pending target. ` +
            `Inspect ${envPath}, remove any retired ledger keys you want reverted to Compose defaults, ` +
            `and replace ${sidecarPath} with ${operatorSeedPayload(currentDigest)} before retrying.`
        )
    }

    // No sidecar yet on an existing persistent carrier: check for unreplaced deployment-owned keys
    // using the quote-aware parser so quoted strings never trigger a false upgrade refusal.
    const
        ownedStatements = extractOwnedStatements(persistentContent, ownedKeys),
        unreplacedKeys  = [...ownedStatements.keys()].filter(key => !replacedKeys.has(key)).sort();

    if (unreplacedKeys.length === 0) return {};

    return recoverPreSidecarOwnership({
        envPath,
        resolvedStatePath,
        currentDigest,
        ownedStatements,
        unreplacedKeys,
        replacedKeys,
        fsModule
    })
}
