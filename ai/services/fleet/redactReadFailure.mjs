import {redactCredentials} from './redactCredentials.mjs';

/**
 * @module ai/services/fleet/redactReadFailure
 * @summary The ONE reduction from a thrown read failure to a projection-safe diagnostic detail,
 * shared by every fleet source that carries a `detail` beside its constant failure reason.
 *
 * Extracted at the SECOND consumer, deliberately: the sibling `redactCredentials` module exists
 * because five adapters each grew a private copy of one redactor and the copies drifted. This
 * helper refuses to start that story again — the memories source held the first private copy,
 * the session-memories source would have been the second.
 *
 * The order is load-bearing and the shared home is what keeps it uniform: message extracted,
 * whitespace collapsed, credential families masked through the shared redaction authority,
 * optional filesystem path redaction (including paths containing spaces such as macOS
 * `Application Support`), and ONLY THEN bounded to `maxLength` chars — redaction replaces, and a
 * replacement can be longer than its match, so a cap applied before it does not bind. Redacting
 * the whole message first is also strictly safer than redacting a truncation of it.
 */

const
    QUOTED_PATH_RE = /(['"])(?:file:\/\/)?(?:(?:\/[^'"\r\n/]+){2,}|[A-Za-z]:\\[^'"\r\n]+)\1/g,
    FILE_URL_RE    = /\bfile:\/\/\/(?:[^\s/'"(),;:]+(?:[ \t]+[^\s/'"(),;:]+){0,6}\/)+[^\s/'"(),;:]+(?:(?:[ \t]+[^\s/'"(),;:]+){0,6}\.[A-Za-z0-9]{1,8})?/g,
    UNIX_PATH_RE   = /(?<![:/\w])\/(?:[^\s/'"(),;:]+(?:[ \t]+[^\s/'"(),;:]+){0,6}\/)+[^\s/'"(),;:]+(?:(?:[ \t]+[^\s/'"(),;:]+){0,6}\.[A-Za-z0-9]{1,8})?/g,
    WIN_PATH_RE    = /\b[A-Za-z]:\\(?:[^\s\\'"(),;:]+(?:[ \t]+[^\s\\'"(),;:]+){0,6}\\)*[^\s\\'"(),;:]+(?:(?:[ \t]+[^\s\\'"(),;:]+){0,6}\.[A-Za-z0-9]{1,8})?/g;

/**
 * @summary Strips absolute Unix, Windows, and `file://` filesystem paths — including segments that
 * contain spaces (such as `/Users/x/Library/Application Support/NeoFleet/agents/seat-1` or quoted
 * paths) — while leaving HTTP(S) URLs and ordinary trailing prose intact.
 * @param {*} text Any diagnostic fragment; non-strings are coerced.
 * @returns {String}
 */
export function redactFilesystemPaths(text) {
    return String(text)
        .replace(QUOTED_PATH_RE, '$1[path]$1')
        .replace(FILE_URL_RE, '[path]')
        .replace(UNIX_PATH_RE, '[path]')
        .replace(WIN_PATH_RE, '[path]')
}

/**
 * @summary Reduce one read failure to a sanitized, bounded diagnostic detail.
 * @param {*} error The thrown value; non-Errors are coerced.
 * @param {Object} [options]
 * @param {Boolean} [options.stripPaths=false] Also strip absolute filesystem paths (including paths with spaces).
 * @param {Number} [options.maxLength=240] Maximum character length applied after redaction.
 * @returns {String|null} the sanitized detail, or `null` when nothing legible remains.
 */
export function redactReadFailure(error, {stripPaths = false, maxLength = 240} = {}) {
    // an Error owns its message even when empty — falling through to String(error) would turn a
    // message-less throw into the literal word "Error", a detail that details nothing
    const raw       = typeof error?.message === 'string' ? error.message : error == null ? '' : String(error),
          collapsed = raw.replace(/\s+/g, ' ').trim(),
          masked    = redactCredentials(collapsed),
          cleaned   = (stripPaths ? redactFilesystemPaths(masked) : masked).slice(0, maxLength);

    return cleaned || null
}

export default redactReadFailure;
