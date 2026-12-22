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
 * @summary The refusal of a file whose content or place is not Fleet's to change.
 * @param {String} filePath
 * @param {String} ownedKeys What Fleet meant to write there.
 * @param {String} reason    Words without file content.
 * @returns {ManagedWorkspacePreparationError}
 */
export function divergentArtifact(filePath, ownedKeys, reason) {
    return new ManagedWorkspacePreparationError(
        `prepareManagedAgentWorkspace: refusing divergent resident-owned path '${filePath}' (${reason}).`,
        {
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {path: filePath, status: WORKSPACE_ARTIFACT_STATES.DIVERGENT, ownedKeys, reason}
        }
    );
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

    const rootStat = await fileSystem.lstat(rootPath).catch(error => {
        if (error?.code === 'ENOENT') return null;
        throw error;
    });
    if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
        throw divergentArtifact(rootPath, label, 'trusted root is not a real directory');
    }

    let current = rootPath;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        const stat = await fileSystem.lstat(current).catch(error => {
            if (error?.code === 'ENOENT') return null;
            throw error;
        });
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
    return fileSystem.readFile(filePath, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error
    })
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
            return {path: filePath, status: WORKSPACE_ARTIFACT_STATES.CREATED, ownedKeys: key}
        } catch (writeError) {
            if (writeError?.code !== 'EEXIST') throw writeError;
            existing = await fileSystem.readFile(filePath, 'utf8')
        }
    }

    const settings = parseJsonObject(existing);

    if (!settings) throw divergentArtifact(filePath, key, 'not a JSON object');

    if (Object.hasOwn(settings, key)) {
        if (isDeepStrictEqual(settings[key], value)) {
            return {path: filePath, status: WORKSPACE_ARTIFACT_STATES.MATCH, ownedKeys: key}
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

        return {path: filePath, status: WORKSPACE_ARTIFACT_STATES.UPDATED, ownedKeys: key}
    }

    const merged = insertJsonProperty(existing, key, value);

    if (!isDeepStrictEqual(parseJsonObject(merged), {...settings, [key]: value})) {
        throw divergentArtifact(filePath, key, 'the insertion could not preserve the file')
    }

    await publishTextAtomically({filePath, content: merged, fileSystem});

    return {path: filePath, status: WORKSPACE_ARTIFACT_STATES.UPDATED, ownedKeys: key}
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
    await assertNoSymlinkSegments({rootPath: trustedRoot, targetPath: filePath, fileSystem, label: key});

    const
        source   = await readOptionalText(filePath, fileSystem),
        settings = source === null ? null : parseJsonObject(source);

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
 * @param {String} source
 * @returns {Object|null}
 * @private
 */
function parseJsonObject(source) {
    try {
        const value = JSON.parse(source);

        return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch {
        return null
    }
}
