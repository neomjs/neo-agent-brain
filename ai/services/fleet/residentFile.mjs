import crypto              from 'node:crypto';
import path                from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {writeFileAtomic}   from '../shared/atomicFileWrite.mjs';
import {
    directJsonProperties,
    editJsonObjectProperties,
    findDirectJsonProperty,
    findJsonObjectRange,
    skipJsonTrivia
} from './launchProfileCustody.mjs';

/**
 * @module ai/services/fleet/residentFile
 * @summary How Fleet changes a file that a seat and its person also write: only below a trusted root, only its own
 * part, atomically, and with a refusal instead of a guess. The workspace preparation at Start and a setting changed
 * while the seat runs share these rules.
 */

/**
 * @summary Convergence states for Fleet-owned workspace artifacts. `DIVERGENT` is emitted on the
 * thrown error's `artifact` field because preparation fails closed instead of returning a launchable
 * result alongside unresolved operator content.
 * @type {Readonly<{CREATED: String, MATCH: String, UPDATED: String, DIVERGENT: String}>}
 */
export const WORKSPACE_ARTIFACT_STATES = Object.freeze({
    CREATED  : 'CREATED',
    MATCH    : 'MATCH',
    UPDATED  : 'UPDATED',
    DIVERGENT: 'DIVERGENT'
});

/** @summary Lowercase 64-character SHA-256 hex digest pattern used by custody receipts. */
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

/**
 * @summary Error for a fail-closed workspace preparation result. `code` is stable for callers;
 * `artifact` contains paths, owned-key names, and state only — never file contents or secret values.
 */
export class ManagedWorkspacePreparationError extends Error {
    constructor(message, {code = 'FLEET_WORKSPACE_PREPARATION_FAILED', artifact} = {}) {
        super(message);
        this.name = 'ManagedWorkspacePreparationError';
        this.code = code;
        if (artifact) this.artifact = artifact;
    }
}

/**
 * @summary Build a fail-closed `FLEET_WORKSPACE_DIVERGENT` error carrying a structured artifact payload.
 * @param {String} message
 * @param {Object} artifact `{path, ownedKeys, reason?}`.
 * @returns {ManagedWorkspacePreparationError}
 */
export function divergentError(message, {path: filePath, ownedKeys, reason}) {
    return new ManagedWorkspacePreparationError(message, {
        code    : 'FLEET_WORKSPACE_DIVERGENT',
        artifact: {path: filePath, status: WORKSPACE_ARTIFACT_STATES.DIVERGENT, ownedKeys, ...(reason ? {reason} : {})}
    })
}

/**
 * @summary The refusal of a file whose content or place is not Fleet's to change.
 * @param {String} filePath
 * @param {String} ownedKeys What Fleet meant to write there.
 * @param {String} reason    Words without file content.
 * @returns {ManagedWorkspacePreparationError}
 */
export function divergentArtifact(filePath, ownedKeys, reason) {
    return divergentError(
        `prepareManagedAgentWorkspace: refusing divergent resident-owned path '${filePath}' (${reason}).`,
        {path: filePath, ownedKeys, reason}
    )
}

/**
 * @summary Build a workspace artifact observation record.
 * @param {String} filePath
 * @param {String} status
 * @param {String} ownedKeys
 * @returns {{path: String, status: String, ownedKeys: String}}
 */
export function artifactRecord(filePath, status, ownedKeys) {
    return {path: filePath, status, ownedKeys}
}

/**
 * @summary Map create/update artifact status from `isNew`.
 * @param {Boolean} isNew
 * @returns {String}
 */
export const writtenStatus = isNew => isNew ? WORKSPACE_ARTIFACT_STATES.CREATED : WORKSPACE_ARTIFACT_STATES.UPDATED;

/**
 * @summary Return `fallback` when `promise` rejects with `ENOENT`, rethrowing all other errors.
 * @param {Promise} promise
 * @param {*}       fallback
 * @returns {Promise<*>}
 */
export function ignoreEnoent(promise, fallback) {
    return promise.catch(error => {
        if (error?.code === 'ENOENT') return fallback;
        throw error
    })
}

/**
 * @summary Return `targetPath` relative to `rootPath` when contained inside it, or `null` otherwise.
 * @param {String} rootPath
 * @param {String} targetPath
 * @returns {String|null}
 */
export function relativeWithin(rootPath, targetPath) {
    const relative = path.relative(rootPath, targetPath);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative
}

/**
 * @summary Promote a matched artifact observation to `UPDATED` when a follow-up step mutated it.
 * @param {Object}  artifact
 * @param {Boolean} [changed=true]
 */
export function markUpdatedIfMatched(artifact, changed = true) {
    if (changed && artifact?.status === WORKSPACE_ARTIFACT_STATES.MATCH) {
        artifact.status = WORKSPACE_ARTIFACT_STATES.UPDATED
    }
}

/**
 * @summary Report whether two JSON-serializable values serialize identically.
 * @param {*} left
 * @param {*} right
 * @returns {Boolean}
 */
export function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * @summary Report whether `value` is a non-null, non-array object.
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
export function isJsonObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Parse optional JSON text as a plain object and validate optional nested object values.
 * @param {String|null} source  JSON text, or `null` to default to `{}`.
 * @param {Function}   [select] Optional `(parsed) => Array<*>` selecting nested values that must be plain objects when defined.
 * @returns {Object} Parsed plain JSON object.
 */
export function parseOptionalJsonObject(source, select = null) {
    const parsed = source === null ? {} : JSON.parse(source);

    if (!isJsonObject(parsed)) throw new TypeError('Expected a JSON object.');

    if (select) {
        for (const value of select(parsed)) {
            if (value !== undefined && !isJsonObject(value)) throw new TypeError('Expected a JSON object.')
        }
    }

    return parsed
}

/**
 * @summary Recursively sort object keys for deterministic JSON serialization and hashing.
 * @param {*} value
 * @returns {*}
 */
export function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (!value || typeof value !== 'object') return value;

    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]))
}

/**
 * @summary Compute a UTF-8 SHA-256 hex digest for custody receipts.
 * @param {String} content
 * @returns {String}
 */
export function hashContent(content) {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * @summary Assert that `value` is a non-empty string, throwing the requested error class with exact prefix.
 * @param {*}        value
 * @param {String}   name
 * @param {Object}  [options]
 * @param {String}  [options.prefix='prepareManagedAgentWorkspace']
 * @param {Function}[options.ErrorType=ManagedWorkspacePreparationError]
 */
export function assertNonEmptyString(value, name, {prefix = 'prepareManagedAgentWorkspace', ErrorType = ManagedWorkspacePreparationError} = {}) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new ErrorType(`${prefix}: '${name}' must be a non-empty string.`)
    }
}

/**
 * @summary Refuses a target outside its trusted root, or one a symlink on the way leads elsewhere. Segments that do
 * not exist yet pass.
 * @param {Object} options
 * @param {String} options.rootPath   The trusted root.
 * @param {String} options.targetPath The path about to be written.
 * @param {Object} options.fileSystem Promise filesystem seam.
 * @param {String} options.label      What Fleet writes there, for the refusal.
 * @returns {Promise<void>}
 * @throws {ManagedWorkspacePreparationError}
 */
export async function assertNoSymlinkSegments({rootPath, targetPath, fileSystem, label}) {
    const relative = path.relative(rootPath, targetPath);

    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw divergentArtifact(targetPath, label, 'path escapes its trusted root');
    }

    const rootStat = await ignoreEnoent(fileSystem.lstat(rootPath), null);
    if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
        throw divergentArtifact(rootPath, label, 'trusted root is not a real directory');
    }

    let current = rootPath;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        const stat = await ignoreEnoent(fileSystem.lstat(current), null);
        if (!stat) break;
        if (stat.isSymbolicLink()) {
            throw divergentArtifact(current, label, 'symlinked resident-owned path segment');
        }
    }
}

/**
 * @summary A file's text, or `null` when it does not exist.
 * @param {String} filePath
 * @param {Object} fileSystem Promise filesystem seam.
 * @returns {Promise<String|null>}
 */
export async function readOptionalText(filePath, fileSystem) {
    return ignoreEnoent(fileSystem.readFile(filePath, 'utf8'), null)
}

/**
 * @summary Guard symlink segments under `trustedRoot`, then read UTF-8 text (`null` when absent and optional).
 * @param {Object}  options
 * @param {String}  options.filePath
 * @param {String}  options.trustedRoot
 * @param {Object}  options.fileSystem
 * @param {String}  options.label
 * @param {Boolean} [options.optional=true]
 * @returns {Promise<String|null>}
 */
export async function readTrustedText({filePath, trustedRoot, fileSystem, label, optional = true}) {
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label});
    return optional ? readOptionalText(filePath, fileSystem) : fileSystem.readFile(filePath, 'utf8')
}

/**
 * @summary Guard symlink segments, read optional UTF-8 text, and parse it as a plain JSON object.
 * @param {Object}   options
 * @param {String}   options.filePath
 * @param {String}   options.trustedRoot
 * @param {String}   options.ownedLabel
 * @param {String}   options.invalidReason
 * @param {Function} [options.select=null]
 * @param {Object}   options.fileSystem
 * @returns {Promise<{source: String|null, parsed: Object}>}
 */
export async function readSafeOptionalJson({filePath, trustedRoot, ownedLabel, invalidReason, select = null, fileSystem}) {
    const source = await readTrustedText({filePath, trustedRoot, fileSystem, label: ownedLabel});
    try {
        return {source, parsed: parseOptionalJsonObject(source, select)}
    } catch {
        throw divergentArtifact(filePath, ownedLabel, invalidReason)
    }
}

/**
 * @summary Replaces a file's text in one step, readable by its owner only.
 * @param {Object} options
 * @param {String} options.filePath
 * @param {String} options.content
 * @param {Object} options.fileSystem Promise filesystem seam.
 * @returns {Promise<void>}
 */
export async function publishTextAtomically({filePath, content, fileSystem}) {
    // Scratch naming and cleanup-on-failure are the primitive's now; the `unlink(tmpPath)` that used
    // to live in the catch referenced a binding this no longer declares.
    await writeFileAtomic(filePath, content, {fsModule: fileSystem, mode: 0o600});
    await fileSystem.chmod(filePath, 0o600)
}

/**
 * @summary Create a new 0600 file with `flag: 'wx'` or atomically replace an existing file after creating
 * parent directories and re-checking symlink segments under `trustedRoot`.
 * @param {Object}  options
 * @param {String}  options.filePath
 * @param {String}  options.content
 * @param {Boolean} options.isNew
 * @param {String}  options.trustedRoot
 * @param {String}  options.label
 * @param {Object}  options.fileSystem
 * @param {Boolean} [options.ensureCreateMode=false]
 * @returns {Promise<void>}
 */
export async function writeManagedFile({filePath, content, isNew, trustedRoot, label, fileSystem, ensureCreateMode = false}) {
    await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label});

    if (isNew) {
        await fileSystem.writeFile(filePath, content, {encoding: 'utf8', flag: 'wx', mode: 0o600});
        if (ensureCreateMode) await fileSystem.chmod(filePath, 0o600)
    } else {
        await publishTextAtomically({filePath, content, fileSystem})
    }
}

/**
 * @summary Back up an existing resident JSON file under `instanceHome`, verify no concurrent rewrite
 * occurred since `source` was read, and atomically publish the updated JSON payload.
 * @param {Object}      options
 * @param {String}      options.filePath
 * @param {String}      options.instanceHome
 * @param {String}      options.backupName
 * @param {String}      options.backupLabel
 * @param {String}      options.ownedLabel
 * @param {String|null} options.source
 * @param {Object}      options.parsed
 * @param {String}      options.conflictReason
 * @param {Number}     [options.dirMode]
 * @param {String|null}[options.targetDir=null]
 * @param {Object}      options.fileSystem
 * @returns {Promise<void>}
 */
export async function backupAndPublishJson({filePath, instanceHome, backupName, backupLabel, ownedLabel, source, parsed, conflictReason, dirMode, targetDir = null, fileSystem}) {
    const
        backup  = path.join(instanceHome, backupName),
        dirOpts = dirMode ? {recursive: true, mode: dirMode} : {recursive: true};

    await assertNoSymlinkSegments({rootPath: instanceHome, targetPath: backup, fileSystem, label: backupLabel});
    await fileSystem.mkdir(instanceHome, dirOpts);
    if (source !== null) await publishTextAtomically({filePath: backup, content: source, fileSystem});

    if (await readOptionalText(filePath, fileSystem) !== source) {
        throw divergentArtifact(filePath, ownedLabel, conflictReason)
    }

    if (targetDir) await fileSystem.mkdir(targetDir, dirOpts);
    await publishTextAtomically({filePath, content: JSON.stringify(parsed, null, 2) + '\n', fileSystem})
}

/**
 * @summary Read and parse one JSON receipt, optionally guarding symlink segments first.
 * @param {Object}  options
 * @param {String}  options.receiptPath       Receipt file path.
 * @param {Object}  options.fileSystem        Promise filesystem seam.
 * @param {String} [options.trustedRoot=null] Optional root bounding symlink checks before reading.
 * @param {String} [options.label='receipt']  Label for symlink divergence errors.
 * @returns {Promise<*|null>} Parsed JSON value, or `null` when absent or malformed.
 */
export async function readJsonReceipt({receiptPath, fileSystem, trustedRoot = null, label = 'receipt'}) {
    const raw = trustedRoot
        ? await readTrustedText({filePath: receiptPath, trustedRoot, fileSystem, label})
        : await readOptionalText(receiptPath, fileSystem);
    if (raw === null) return null;

    try { return JSON.parse(raw) }
    catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error
    }
}

/**
 * @summary Serialize and atomically publish one JSON receipt, ensuring its parent directory exists.
 * @param {Object}   options
 * @param {String}   options.receiptPath          Receipt file path.
 * @param {*}        options.payload              JSON-serializable receipt payload.
 * @param {Object}   options.fileSystem           Promise filesystem seam.
 * @param {String}  [options.trustedRoot=null]    Optional root bounding symlink checks before writing.
 * @param {String}  [options.label='receipt']     Label for symlink divergence errors.
 * @param {Boolean} [options.skipUnchanged=false] Skip writing when on-disk bytes already match.
 * @returns {Promise<Boolean>} Whether the receipt was written.
 */
export async function writeJsonReceipt({receiptPath, payload, fileSystem, trustedRoot = null, label = 'receipt', skipUnchanged = false}) {
    if (trustedRoot) await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: receiptPath, fileSystem, label});

    const content = JSON.stringify(payload, null, 2) + '\n';
    if (skipUnchanged && await readOptionalText(receiptPath, fileSystem) === content) return false;

    await fileSystem.mkdir(path.dirname(receiptPath), {recursive: true});
    await publishTextAtomically({filePath: receiptPath, content, fileSystem});
    return true
}

/**
 * @summary Remove one receipt file if present, guarding symlink segments first.
 * @param {Object} options
 * @param {String} options.receiptPath Receipt file path.
 * @param {String} options.trustedRoot Root bounding symlink checks.
 * @param {String} options.label       Label for symlink divergence errors.
 * @param {Object} options.fileSystem  Promise filesystem seam.
 * @returns {Promise<Boolean>} `true` when unlinked, `false` when already absent (`ENOENT`).
 */
export async function removeReceiptFile({receiptPath, trustedRoot, label, fileSystem}) {
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: receiptPath, fileSystem, label});

    return ignoreEnoent(fileSystem.unlink(receiptPath).then(() => true), false)
}

/**
 * @summary The owned-projection digests a projection receipt admits: the one Fleet wrote last, and the
 * one before it while that write is in flight. Empty when no receipt can vouch.
 * @param {Object}      options
 * @param {String}      options.receiptPath                   Receipt file path.
 * @param {String}      options.artifact                      Expected target artifact basename.
 * @param {Number}     [options.version=1]                    Expected receipt schema version.
 * @param {String|null}[options.trustedRoot=null]             Optional root bounding symlink checks.
 * @param {String}     [options.label='project MCP receipt']  Label for symlink divergence errors.
 * @param {Object}      options.fileSystem                    Promise filesystem seam.
 * @returns {Promise<String[]>} Validated sha256 digests admitted by the receipt.
 */
export async function readProjectionReceipt({receiptPath, artifact, version = 1, trustedRoot = null, label = 'project MCP receipt', fileSystem}) {
    const receipt = await readJsonReceipt({receiptPath, trustedRoot, label, fileSystem});

    return receipt?.version === version && receipt.artifact === artifact
        ? [receipt.sha256, receipt.previous].filter(hash => SHA256_HEX_PATTERN.test(hash ?? ''))
        : []
}

/**
 * @summary Record the owned-projection digest Fleet wrote to a managed artifact, keeping the prior digest
 * admissible while the target write is in flight.
 * @param {Object}      options
 * @param {String}      options.receiptPath                   Receipt file path.
 * @param {String}      options.artifact                      Target artifact basename.
 * @param {Number}     [options.version=1]                    Receipt schema version.
 * @param {String}      options.sha256                        Desired owned-projection sha256 digest.
 * @param {String|null}[options.previous=null]                Prior owned-projection sha256 digest.
 * @param {String|null}[options.trustedRoot=null]             Optional root bounding symlink checks.
 * @param {String}     [options.label='project MCP receipt']  Label for symlink divergence errors.
 * @param {Object}      options.fileSystem                    Promise filesystem seam.
 * @returns {Promise<void>}
 */
export async function writeProjectionReceipt({receiptPath, artifact, version = 1, sha256, previous = null, trustedRoot = null, label = 'project MCP receipt', fileSystem}) {
    await writeJsonReceipt({
        receiptPath,
        payload: {version, artifact, sha256, previous: previous && previous !== sha256 ? previous : null},
        trustedRoot, label, fileSystem
    })
}

/**
 * @summary The sha256 a content receipt records for its file, or `null` when no receipt can vouch for
 * it: absent, malformed, or naming another file. `null` grants no authority, so the caller fails closed.
 * @param {Object} options
 * @param {String} options.receiptPath
 * @param {String} options.filePath
 * @param {String} options.trustedRoot
 * @param {Object} options.fileSystem
 * @returns {Promise<String|null>}
 */
export async function readContentReceipt({receiptPath, filePath, trustedRoot, fileSystem}) {
    const receipt = await readJsonReceipt({receiptPath, fileSystem, trustedRoot, label: 'content receipt'});

    return receipt?.version === 1 && receipt.artifact === path.basename(filePath) && SHA256_HEX_PATTERN.test(receipt.sha256 ?? '')
        ? receipt.sha256
        : null
}

/**
 * @summary Converge one Fleet-owned projection inside a resident config file under a sha256 custody receipt.
 * Only a projection admitted by the receipt (or `isFormerProjection`) may be replaced; the receipt names
 * the desired digest with the prior digest before the target file is atomically published.
 * @param {Object} options Convergence paths, callbacks, and policy flags.
 * @returns {Promise<Object|null>} Artifact observation, or `null` when skipped.
 */
export async function convergeReceiptedProjection(options) {
    const {
        filePath, receiptPath, receiptVersion = 1, receiptLabel, ownedLabel, trustedRoot, fileSystem,
        requireExisting = false, skipWhenAbsent = false, skipEmptyMatch = false, recordEmptyMatch = false,
        chmodOnMatch = null, parseSource, resolveDesired, renderContent, isFormerProjection = null,
        invalidReason, divergentReason, concurrentWriteReason = null
    } = options;

    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: ownedLabel});
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: receiptPath, fileSystem, label: receiptLabel});

    const source = requireExisting ? await fileSystem.readFile(filePath, 'utf8') : await readOptionalText(filePath, fileSystem);
    if (source === null && skipWhenAbsent) return null;

    let actual, context;
    try { ({actual, context} = parseSource(source)) }
    catch { throw divergentArtifact(filePath, ownedLabel, invalidReason) }

    const
        {desired, content: preRendered} = resolveDesired({source, actual, context}),
        artifact                        = path.basename(filePath),
        hasActual                       = Object.keys(actual).length > 0,
        actualHash                      = hashContent(JSON.stringify(actual)),
        desiredHash                     = hashContent(JSON.stringify(desired)),
        recorded                        = await readProjectionReceipt({receiptPath, artifact, version: receiptVersion, fileSystem}),
        record                          = previous => writeProjectionReceipt({receiptPath, artifact, version: receiptVersion, sha256: desiredHash, previous, fileSystem});

    if (source !== null && actualHash === desiredHash) {
        if (skipEmptyMatch && !hasActual) return null;
        if (chmodOnMatch) await fileSystem.chmod(filePath, chmodOnMatch);
        if ((recordEmptyMatch || hasActual) && !recorded.includes(desiredHash)) await record(null);
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, ownedLabel)
    }

    if (hasActual && !recorded.includes(actualHash) && !isFormerProjection?.(actual)) {
        throw divergentArtifact(filePath, ownedLabel, divergentReason)
    }

    const output = preRendered ?? renderContent({source, actual, context, desired, desiredHash});

    await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
    await record(hasActual ? actualHash : null);

    if (concurrentWriteReason && await readOptionalText(filePath, fileSystem) !== source) {
        throw divergentArtifact(filePath, ownedLabel, concurrentWriteReason)
    }

    await publishTextAtomically({filePath, content: output, fileSystem});
    return artifactRecord(filePath, writtenStatus(source === null), ownedLabel)
}

/**
 * @summary Retire a Fleet-written file only when its bytes still match Fleet's content receipt.
 * @param {Object} options
 * @param {String} options.filePath     Target file path.
 * @param {String} options.receiptPath  Sibling content receipt path.
 * @param {String} options.trustedRoot  Root bounding symlink checks.
 * @param {Object} options.fileSystem   Promise filesystem seam.
 * @param {String} options.ownedLabel   Label for symlink checks, divergence errors, and artifact observation.
 * @param {String} options.editedReason Divergence reason when on-disk bytes differ from the receipt.
 * @returns {Promise<{artifact: Object|null, unreceipted: Boolean}>}
 */
export async function retireReceiptBoundFile({filePath, receiptPath, trustedRoot, fileSystem, ownedLabel, editedReason}) {
    const existing = await readTrustedText({filePath, trustedRoot, fileSystem, label: ownedLabel});
    if (existing === null) {
        await removeReceiptFile({receiptPath, trustedRoot, label: 'content receipt', fileSystem});
        return {artifact: null, unreceipted: false}
    }

    const recorded = await readContentReceipt({receiptPath, filePath, trustedRoot, fileSystem});
    if (recorded === null) return {artifact: null, unreceipted: true};
    if (recorded !== hashContent(existing)) throw divergentArtifact(filePath, ownedLabel, editedReason);

    await fileSystem.unlink(filePath);
    await removeReceiptFile({receiptPath, trustedRoot, label: 'content receipt', fileSystem});

    return {artifact: artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, `${ownedLabel} retired`), unreceipted: false}
}

/**
 * @summary Converges one Fleet-owned text file: create it when absent, match it when its owned
 * projection agrees, refuse the start otherwise. With a `receiptPath`, a file that still hashes to
 * Fleet's last write is Fleet's to replace, so generated content can follow its source; a person's
 * edit, or a missing or malformed receipt, still refuses. Matching bytes do not establish authorship:
 * only an actual Fleet create/update records a write.
 * @param {Object}      options
 * @param {String}      options.filePath
 * @param {String}      options.desiredContent
 * @param {Function}    options.ownedProjection
 * @param {String}      options.ownedLabel
 * @param {String}      options.trustedRoot
 * @param {Object}      options.fileSystem
 * @param {String|null}[options.receiptPath=null]
 * @returns {Promise<Object>}
 */
export async function convergeTextArtifact({filePath, desiredContent, ownedProjection, ownedLabel, trustedRoot, fileSystem, receiptPath = null}) {
    const recordWrite = content => receiptPath && writeJsonReceipt({
        receiptPath,
        payload      : {version: 1, artifact: path.basename(filePath), sha256: hashContent(content)},
        trustedRoot, label: 'content receipt', skipUnchanged: true, fileSystem
    });

    let existing = await readTrustedText({filePath, trustedRoot, fileSystem, label: ownedLabel});
    if (existing === null) {
        await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
        await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: ownedLabel});
        try {
            await fileSystem.writeFile(filePath, desiredContent, {encoding: 'utf8', flag: 'wx', mode: 0o600});
            await recordWrite(desiredContent);
            return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.CREATED, ownedLabel)
        } catch (writeError) {
            if (writeError?.code !== 'EEXIST') throw writeError;
            existing = await fileSystem.readFile(filePath, 'utf8')
        }
    }

    const
        actual  = ownedProjection(existing),
        desired = ownedProjection(desiredContent);

    if (sameJson(actual, desired)) {
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, ownedLabel)
    }

    if (receiptPath && await readContentReceipt({receiptPath, filePath, trustedRoot, fileSystem}) === hashContent(existing)) {
        await publishTextAtomically({filePath, content: desiredContent, fileSystem});
        await recordWrite(desiredContent);
        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, ownedLabel)
    }

    throw divergentError(
        `prepareManagedAgentWorkspace: refusing to overwrite divergent Fleet-owned content at '${filePath}' (${ownedLabel}).`,
        {path: filePath, ownedKeys: ownedLabel, reason: actual.__invalidJson ? 'invalid JSON' : 'Fleet-owned keys differ or are missing'}
    )
}

/**
 * @summary Converges one directory: create it when absent (with `mode` when given), match it when it
 * is a real directory, refuse a symlink or any other entry. An existing directory keeps its mode.
 * @param {String}  directoryPath
 * @param {String}  trustedRoot
 * @param {Object}  fileSystem
 * @param {Object} [options]
 * @param {Number} [options.mode]
 * @returns {Promise<Object>}
 */
export async function ensureDirectoryArtifact(directoryPath, trustedRoot, fileSystem, {mode} = {}) {
    const stat = await ignoreEnoent(fileSystem.lstat(directoryPath), null);

    if (stat) {
        if (stat.isSymbolicLink()) {
            throw divergentArtifact(directoryPath, 'directory', 'symlinked resident-owned directory')
        }
        if (!stat.isDirectory()) {
            throw divergentError(
                `prepareManagedAgentWorkspace: expected directory '${directoryPath}', found another filesystem entry.`,
                {path: directoryPath, ownedKeys: 'directory'}
            )
        }
        return artifactRecord(directoryPath, WORKSPACE_ARTIFACT_STATES.MATCH, 'directory')
    }

    await fileSystem.mkdir(directoryPath, {recursive: true, ...(mode ? {mode} : {})});
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: directoryPath, fileSystem, label: 'directory'});
    return artifactRecord(directoryPath, WORKSPACE_ARTIFACT_STATES.CREATED, 'directory')
}

/**
 * @summary Converges one Fleet-owned top-level key in a JSON settings file the seat and its person also
 * write. The key goes into the file's own text, so every other byte stays as it was. A value already
 * there that differs is refused, never replaced: it is someone else's decision about the same thing.
 * Two callers know better: `previousValue` is the value Fleet itself wrote at a relocated seat's previous
 * home, and `replace` marks a value the operator declared for this seat, which outranks what stands there.
 * @param {Object} options
 * @param {String} options.filePath    The settings file.
 * @param {String} options.key         The Fleet-owned top-level key.
 * @param {*}      options.value       Its JSON-serializable value.
 * @param {*}      [options.previousValue=null] Fleet's value at the seat's previous home, replaced in place.
 * @param {Boolean} [options.replace=false] Whether a different value is replaced instead of refused.
 * @param {String} options.trustedRoot The root no path segment may leave by a symlink.
 * @param {Object} options.fileSystem  Promise filesystem seam.
 * @returns {Promise<Object>} The artifact, `CREATED`, `MATCH` or `UPDATED`.
 * @throws {ManagedWorkspacePreparationError} For a file that is not a JSON object, or a different value.
 */
export async function convergeJsonSetting({filePath, key, value, previousValue = null, replace = false, trustedRoot, fileSystem}) {
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: key});

    let existing;

    try {
        existing = await fileSystem.readFile(filePath, 'utf8')
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;

        await fileSystem.mkdir(path.dirname(filePath), {recursive: true});
        await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: key});

        try {
            await fileSystem.writeFile(filePath, `${JSON.stringify({[key]: value}, null, 4)}\n`, {encoding: 'utf8', flag: 'wx', mode: 0o600});
            return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.CREATED, key)
        } catch (writeError) {
            if (writeError?.code !== 'EEXIST') throw writeError;
            existing = await fileSystem.readFile(filePath, 'utf8')
        }
    }

    const settings = parseJsonObject(existing);

    if (!settings) throw divergentArtifact(filePath, key, 'not a JSON object');

    if (Object.hasOwn(settings, key)) {
        if (isDeepStrictEqual(settings[key], value)) {
            return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.MATCH, key)
        }

        if (!replace && (previousValue === null || !isDeepStrictEqual(settings[key], previousValue))) {
            throw divergentArtifact(filePath, key, `it already names another ${key}`)
        }

        const
            property = findDirectJsonProperty(existing, findJsonObjectRange(existing), key),
            replaced = property && existing.slice(0, property.valueStart) + JSON.stringify(value) + existing.slice(property.valueEnd);

        if (!replaced || !isDeepStrictEqual(parseJsonObject(replaced), {...settings, [key]: value})) {
            throw divergentArtifact(filePath, key, 'the replacement could not preserve the file')
        }

        await publishTextAtomically({filePath, content: replaced, fileSystem});

        return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, key)
    }

    const merged = insertJsonProperty(existing, key, value);

    if (!isDeepStrictEqual(parseJsonObject(merged), {...settings, [key]: value})) {
        throw divergentArtifact(filePath, key, 'the insertion could not preserve the file')
    }

    await publishTextAtomically({filePath, content: merged, fileSystem});

    return artifactRecord(filePath, WORKSPACE_ARTIFACT_STATES.UPDATED, key)
}

/**
 * @summary Takes one Fleet-written top-level key out of a JSON settings file while it still holds `value`, every
 * other entry kept. A missing file, one that is no JSON object, and another value stay as they are.
 * @param {Object} options
 * @param {String} options.filePath    The settings file.
 * @param {String} options.key         The Fleet-owned top-level key.
 * @param {*}      options.value       The value Fleet wrote.
 * @param {String} options.trustedRoot The root no path segment may leave by a symlink.
 * @param {Object} options.fileSystem  Promise filesystem seam.
 * @returns {Promise<Boolean>} Whether the key was removed.
 * @throws {ManagedWorkspacePreparationError} When the removal would touch another entry.
 */
export async function withdrawJsonSetting({filePath, key, value, trustedRoot, fileSystem}) {
    const
        source   = await readTrustedText({filePath, trustedRoot, fileSystem, label: key}),
        settings = parseJsonObject(source);

    if (!settings || !isDeepStrictEqual(settings[key], value)) return false;

    const
        range   = findJsonObjectRange(source),
        content = editJsonObjectProperties(source, range, directJsonProperties(source, range), {remove: new Set([key])}),
        others  = {...settings};

    delete others[key];

    if (!isDeepStrictEqual(parseJsonObject(content), others)) {
        throw divergentArtifact(filePath, key, 'the removal could not preserve the file')
    }

    await publishTextAtomically({filePath, content, fileSystem});

    return true
}

/**
 * @summary Inserts one property at the top of a JSON object's source, leaving every other byte as it
 * was. The new line takes the indentation of the property after it, or four spaces in an empty object.
 * @param {String} source A JSON object's source.
 * @param {String} key
 * @param {*}      value
 * @returns {String}
 * @private
 */
function insertJsonProperty(source, key, value) {
    const
        open  = findJsonObjectRange(source).start + 1,
        first = skipJsonTrivia(source, open),
        entry = `${JSON.stringify(key)}: ${JSON.stringify(value)}`;

    if (source[first] === '}') {
        return `${source.slice(0, open)}\n    ${entry}\n${source.slice(first)}`
    }

    const lead = source.slice(open, first);

    return `${source.slice(0, open)}${lead.includes('\n') ? lead.slice(lead.lastIndexOf('\n')) : ''}${entry},${source.slice(open)}`
}

/**
 * @summary Parses strict JSON and keeps it only when it is a plain object.
 * @param {String|null} source
 * @returns {Object|null}
 * @private
 */
function parseJsonObject(source) {
    if (source === null) return null;
    try {
        return parseOptionalJsonObject(source)
    } catch {
        return null
    }
}
