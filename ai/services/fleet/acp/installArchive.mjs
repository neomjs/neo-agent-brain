/**
 * @module Neo.ai.services.fleet.acp.installArchive
 * @summary Pure security-hardened archive inspection, extraction, path-containment, and package-spec
 * helpers for {@link Neo.ai.services.fleet.acp.InstallService}.
 *
 * Parses POSIX/ustar/PAX `.tar.gz`/`.tgz` and `.zip` archives directly in Node.js (using `node:zlib`,
 * including built-in `zlib.crc32`) so path traversal (`../`), absolute paths, escaping symlinks or
 * hardlinks, broken/truncated streams, and CRC mismatches are rejected before any unsafe entry is
 * written to disk. Also validates pinned `npx`/`uvx` package specs, scans `node_modules` for
 * `preinstall`/`install`/`postinstall` lifecycle scripts, and verifies that every resolved executable
 * lies strictly inside its versioned install folder.
 */

import {execFile}  from 'node:child_process';
import fs          from 'node:fs';
import fsPromises  from 'node:fs/promises';
import path        from 'node:path';
import process     from 'node:process';
import {promisify} from 'node:util';
import zlib        from 'node:zlib';

const
    execFileAsync     = promisify(execFile),
    SAFE_SEGMENT_RE   = /^[a-z0-9][a-z0-9._+-]{0,127}$/i,
    LIFECYCLE_SCRIPTS = Object.freeze(['preinstall', 'install', 'postinstall']),
    ZIP_EOCD_SIG      = 0x06054b50,
    ZIP_CEN_SIG       = 0x02014b50,
    ZIP_LOC_SIG       = 0x04034b50,
    TAR_BLOCK_SIZE    = 512,
    MAX_ARCHIVE_FILES = 50000;

/**
 * @summary Builds a structured installation error carrying `code`, `step`, and optional extra fields.
 * @param {String} message
 * @param {Object} [details={}]
 * @returns {Error}
 */
export function createInstallError(message, details = {}) {
    const error = new Error(message);

    Object.assign(error, details);
    return error
}

/**
 * @summary Validates a single directory segment (`agentId` or `version`) so it can never traverse
 * outside the install root (`..`, slashes, leading dots, NUL bytes, or empty values are refused).
 * @param {*}      value
 * @param {String} fieldName
 * @returns {String}
 */
export function validateInstallSegment(value, fieldName) {
    if (typeof value !== 'string') {
        throw createInstallError(`${fieldName} must be a non-empty string`, {
            code: 'invalid-segment',
            step: 'validate'
        })
    }

    const trimmed = value.trim();

    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..') ||
        trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\u0000') ||
        !SAFE_SEGMENT_RE.test(trimmed)) {
        throw createInstallError(`invalid ${fieldName} "${trimmed}"`, {
            code: 'invalid-segment',
            step: 'validate'
        })
    }

    return trimmed
}

/**
 * @summary Checks lexically whether `candidatePath` resides inside `rootDir` (or equals it when
 * `allowRoot` is true).
 * @param {String}  rootDir
 * @param {String}  candidatePath
 * @param {Boolean} [allowRoot=false]
 * @returns {Boolean}
 */
export function isPathInside(rootDir, candidatePath, allowRoot = false) {
    const
        resolvedRoot   = path.resolve(rootDir),
        resolvedTarget = path.resolve(candidatePath),
        relative       = path.relative(resolvedRoot, resolvedTarget);

    if (relative === '') return allowRoot;

    return !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * @summary Validates an archive entry path and resolves its destination strictly inside `targetDir`.
 * Rejects NUL bytes, absolute POSIX/Windows paths, drive letters, and `..` traversal segments.
 * @param {String} targetDir
 * @param {String} rawEntryName
 * @returns {{destination: String, normalized: String}}
 */
export function resolveSafeArchiveEntryPath(targetDir, rawEntryName) {
    if (typeof rawEntryName !== 'string' || rawEntryName.length === 0) {
        throw createInstallError('archive contains an empty entry path', {
            code: 'invalid-archive-path',
            step: 'unpack'
        })
    }

    if (rawEntryName.includes('\u0000')) {
        throw createInstallError('archive entry path contains a NUL byte', {
            code: 'path-traversal',
            step: 'unpack'
        })
    }

    const normalizedSlashes = rawEntryName.replace(/\\/g, '/');

    if (normalizedSlashes.startsWith('/') || /^[a-z]:/i.test(normalizedSlashes)) {
        throw createInstallError(`archive entry "${rawEntryName}" uses an absolute path`, {
            code: 'path-traversal',
            step: 'unpack'
        })
    }

    const
        parts = normalizedSlashes.split('/').filter(part => part.length > 0 && part !== '.'),
        clean = [];

    for (const part of parts) {
        if (part === '..') {
            throw createInstallError(`archive entry "${rawEntryName}" escapes target directory`, {
                code: 'path-traversal',
                step: 'unpack'
            })
        }
        clean.push(part)
    }

    if (clean.length === 0) {
        return {destination: path.resolve(targetDir), normalized: '.'}
    }

    const destination = path.resolve(targetDir, ...clean);

    if (!isPathInside(targetDir, destination, false)) {
        throw createInstallError(`archive entry "${rawEntryName}" escapes target directory`, {
            code: 'path-traversal',
            step: 'unpack'
        })
    }

    return {destination, normalized: clean.join('/')}
}

/**
 * @summary Validates that a symlink or hardlink target resolves strictly inside `targetDir`.
 * Rejects absolute targets, NUL bytes, Windows drive prefixes, and relative links that escape
 * `targetDir` from the link's parent directory.
 * @param {String} targetDir
 * @param {String} entryDestination
 * @param {String} linkTarget
 * @param {Boolean} [isHardlink=false]
 */
export function assertSafeLinkTarget(targetDir, entryDestination, linkTarget, isHardlink = false) {
    if (typeof linkTarget !== 'string' || linkTarget.length === 0 || linkTarget.includes('\u0000')) {
        throw createInstallError('archive link target is missing or invalid', {
            code: 'symlink-escape',
            step: 'unpack'
        })
    }

    const unixTarget = linkTarget.replace(/\\/g, '/');

    if (unixTarget.startsWith('/') || /^[a-z]:/i.test(unixTarget)) {
        throw createInstallError(`archive link target "${linkTarget}" is absolute and escapes target directory`, {
            code: 'symlink-escape',
            step: 'unpack'
        })
    }

    const baseDir  = isHardlink ? path.resolve(targetDir) : path.dirname(entryDestination),
          resolved = path.resolve(baseDir, unixTarget);

    if (!isPathInside(targetDir, resolved, false)) {
        throw createInstallError(`archive link target "${linkTarget}" escapes target directory`, {
            code: 'symlink-escape',
            step: 'unpack'
        })
    }
}

/**
 * @summary Detects the archive format from a binary download URL or filename.
 * @param {String} urlOrName
 * @returns {'raw'|'tar.bz2'|'tar.gz'|'tar.xz'|'zip'}
 */
export function detectArchiveFormat(urlOrName) {
    let pathname = String(urlOrName || '');

    try {
        pathname = new URL(pathname).pathname
    } catch {
        // Plain filename or path
    }

    const lower = pathname.toLowerCase();

    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
    if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) return 'tar.bz2';
    if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
    if (lower.endsWith('.zip')) return 'zip';

    return 'raw'
}

/**
 * @summary Reads a NUL-terminated UTF-8 string from a tar header field slice.
 * @param {Buffer} buf
 * @param {Number} start
 * @param {Number} length
 * @returns {String}
 * @private
 */
function readTarString(buf, start, length) {
    const slice = buf.subarray(start, start + length),
          zero  = slice.indexOf(0);

    return slice.subarray(0, zero === -1 ? length : zero).toString('utf8')
}

/**
 * @summary Parses a tar octal or base-256 numeric header field.
 * @param {Buffer} buf
 * @param {Number} start
 * @param {Number} length
 * @returns {Number}
 * @private
 */
function readTarNumber(buf, start, length) {
    if ((buf[start] & 0x80) !== 0) {
        let value = 0;

        for (let i = start + 1; i < start + length; i++) {
            value = value * 256 + buf[i]
        }

        return value
    }

    const raw = readTarString(buf, start, length).trim();

    if (!raw) return 0;

    const parsed = parseInt(raw, 8);

    if (!Number.isFinite(parsed) || parsed < 0) {
        throw createInstallError(`corrupt tar numeric header "${raw}"`, {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    return parsed
}

/**
 * @summary Verifies a 512-byte POSIX/ustar tar header checksum.
 * @param {Buffer} header
 * @returns {Boolean}
 * @private
 */
function verifyTarHeaderChecksum(header) {
    const expected = readTarNumber(header, 148, 8);
    let   unsigned = 0,
          signed   = 0;

    for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
        const byte = (i >= 148 && i < 156) ? 0x20 : header[i];

        unsigned += byte;
        signed   += byte > 127 ? byte - 256 : byte
    }

    return expected === unsigned || expected === signed
}

/**
 * @summary Parses POSIX PAX extended header key/value records (`<len> <key>=<value>\n`).
 * @param {Buffer} data
 * @returns {Object<String, String>}
 * @private
 */
function parsePaxHeader(data) {
    const text   = data.toString('utf8'),
          result = {};
    let   cursor = 0;

    while (cursor < text.length) {
        const space = text.indexOf(' ', cursor);

        if (space === -1) break;

        const recordLen = Number(text.slice(cursor, space));

        if (!Number.isInteger(recordLen) || recordLen <= 0) break;

        const record = text.slice(space + 1, cursor + recordLen).replace(/\n$/, ''),
              eq     = record.indexOf('=');

        if (eq !== -1) {
            result[record.slice(0, eq)] = record.slice(eq + 1)
        }

        cursor += recordLen
    }

    return result
}

/**
 * @summary Parses an uncompressed POSIX/ustar/PAX/GNU tar buffer into validated entry objects,
 * throwing `broken-archive` on truncated streams or invalid header checksums.
 * @param {Buffer} buffer
 * @returns {Array<{data: Buffer, linkname: String, mode: Number, name: String, type: String}>}
 */
export function parseTarEntries(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < TAR_BLOCK_SIZE) {
        throw createInstallError('tar archive is empty or truncated', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    const entries = [];
    let   offset  = 0,
          pax     = null,
          gnuLongName = null,
          gnuLongLink = null;

    while (offset + TAR_BLOCK_SIZE <= buffer.length) {
        const header = buffer.subarray(offset, offset + TAR_BLOCK_SIZE);

        if (header.every(byte => byte === 0)) {
            offset += TAR_BLOCK_SIZE;
            continue
        }

        if (!verifyTarHeaderChecksum(header)) {
            throw createInstallError(`invalid tar header checksum at offset ${offset}`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const
            rawName   = readTarString(header, 0, 100),
            mode      = readTarNumber(header, 100, 8),
            size      = readTarNumber(header, 124, 12),
            typeFlag  = String.fromCharCode(header[156] || 0x30),
            rawLink   = readTarString(header, 157, 100),
            prefix    = readTarString(header, 345, 155),
            dataStart = offset + TAR_BLOCK_SIZE,
            dataEnd   = dataStart + size,
            paddedEnd = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

        if (dataEnd > buffer.length) {
            throw createInstallError(`truncated tar entry "${rawName}"`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const data = buffer.subarray(dataStart, dataEnd);

        offset = paddedEnd;

        if (typeFlag === 'x') {
            pax = parsePaxHeader(data);
            continue
        }

        if (typeFlag === 'g') {
            continue
        }

        if (typeFlag === 'L') {
            gnuLongName = data.toString('utf8').replace(/\0+$/, '');
            continue
        }

        if (typeFlag === 'K') {
            gnuLongLink = data.toString('utf8').replace(/\0+$/, '');
            continue
        }

        const
            baseName = prefix ? `${prefix}/${rawName}` : rawName,
            name     = pax?.path ?? gnuLongName ?? baseName,
            linkname = pax?.linkpath ?? gnuLongLink ?? rawLink;

        pax         = null;
        gnuLongName = null;
        gnuLongLink = null;

        let type = 'file';

        if (typeFlag === '5' || (typeFlag === '0' && name.endsWith('/'))) type = 'directory';
        else if (typeFlag === '2') type = 'symlink';
        else if (typeFlag === '1') type = 'hardlink';
        else if (typeFlag !== '0' && typeFlag !== '\0') {
            throw createInstallError(`unsupported tar entry type "${typeFlag}" for "${name}"`, {
                code: 'unsupported-archive-entry',
                step: 'unpack'
            })
        }

        entries.push({data, linkname, mode, name, type});

        if (entries.length > MAX_ARCHIVE_FILES) {
            throw createInstallError(`archive exceeds maximum entry count (${MAX_ARCHIVE_FILES})`, {
                code: 'archive-too-large',
                step: 'unpack'
            })
        }
    }

    if (entries.length === 0) {
        throw createInstallError('tar archive contains no entries', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    return entries
}

/**
 * @summary Parses a ZIP buffer from its End-of-Central-Directory and Central Directory headers,
 * inflating Deflate/Store entries and checking CRC32 checksums.
 * @param {Buffer} buffer
 * @returns {Array<{data: Buffer, linkname: String, mode: Number, name: String, type: String}>}
 */
export function parseZipEntries(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
        throw createInstallError('zip archive is empty or truncated', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    const minEocd = Math.max(0, buffer.length - 65557);
    let   eocdPos = -1;

    for (let pos = buffer.length - 22; pos >= minEocd; pos--) {
        if (buffer.readUInt32LE(pos) === ZIP_EOCD_SIG) {
            eocdPos = pos;
            break
        }
    }

    if (eocdPos === -1) {
        throw createInstallError('zip end-of-central-directory record not found', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    const
        entryCount = buffer.readUInt16LE(eocdPos + 10),
        cdSize     = buffer.readUInt32LE(eocdPos + 12),
        cdOffset   = buffer.readUInt32LE(eocdPos + 16);

    if (entryCount > MAX_ARCHIVE_FILES || cdOffset + cdSize > buffer.length) {
        throw createInstallError('zip central directory is out of bounds', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    const entries = [];
    let   cursor  = cdOffset;

    for (let i = 0; i < entryCount; i++) {
        if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CEN_SIG) {
            throw createInstallError('corrupt zip central directory header', {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const
            method        = buffer.readUInt16LE(cursor + 10),
            expectedCrc   = buffer.readUInt32LE(cursor + 16),
            compSize      = buffer.readUInt32LE(cursor + 20),
            uncompSize    = buffer.readUInt32LE(cursor + 24),
            nameLen       = buffer.readUInt16LE(cursor + 28),
            extraLen      = buffer.readUInt16LE(cursor + 30),
            commentLen    = buffer.readUInt16LE(cursor + 32),
            externalAttrs = buffer.readUInt32LE(cursor + 38),
            localOffset   = buffer.readUInt32LE(cursor + 42),
            name          = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

        cursor += 46 + nameLen + extraLen + commentLen;

        if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== ZIP_LOC_SIG) {
            throw createInstallError(`corrupt zip local header for "${name}"`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const
            locNameLen  = buffer.readUInt16LE(localOffset + 26),
            locExtraLen = buffer.readUInt16LE(localOffset + 28),
            dataStart   = localOffset + 30 + locNameLen + locExtraLen,
            dataEnd     = dataStart + compSize;

        if (dataEnd > buffer.length) {
            throw createInstallError(`truncated zip data for "${name}"`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const rawData = buffer.subarray(dataStart, dataEnd);
        let   data;

        if (method === 0) {
            data = Buffer.from(rawData)
        } else if (method === 8) {
            try {
                data = zlib.inflateRawSync(rawData)
            } catch (error) {
                throw createInstallError(`corrupt deflate stream for "${name}": ${error.message}`, {
                    code: 'broken-archive',
                    step: 'unpack'
                })
            }
        } else {
            throw createInstallError(`unsupported zip compression method ${method} for "${name}"`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        if (data.length !== uncompSize || zlib.crc32(data) !== expectedCrc) {
            throw createInstallError(`zip integrity check failed for "${name}"`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const
            unixMode  = (externalAttrs >>> 16) & 0xffff,
            fileType  = unixMode & 0o170000,
            isSymlink = fileType === 0o120000,
            isDir     = !isSymlink && (name.endsWith('/') || fileType === 0o040000),
            mode      = (unixMode & 0o777) || (isDir ? 0o755 : 0o644);

        entries.push({
            data,
            linkname: isSymlink ? data.toString('utf8') : '',
            mode,
            name,
            type    : isSymlink ? 'symlink' : (isDir ? 'directory' : 'file')
        })
    }

    if (entries.length === 0) {
        throw createInstallError('zip archive contains no entries', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    return entries
}

/**
 * @summary Audits every parsed archive entry before writing, then materializes directories, files,
 * and strictly contained internal links under `targetDir` and re-verifies realpath containment.
 * @param {Array<Object>} entries
 * @param {String}        targetDir
 * @returns {Promise<void>}
 * @private
 */
async function materializeSafeEntries(entries, targetDir) {
    const resolvedTargetDir = path.resolve(targetDir);

    // Phase 1: validate every entry and link target BEFORE touching disk.
    const planned = entries.map(entry => {
        const {destination, normalized} = resolveSafeArchiveEntryPath(resolvedTargetDir, entry.name);

        if (entry.type === 'symlink') {
            assertSafeLinkTarget(resolvedTargetDir, destination, entry.linkname, false)
        } else if (entry.type === 'hardlink') {
            assertSafeLinkTarget(resolvedTargetDir, destination, entry.linkname, true)
        }

        return {...entry, destination, normalized}
    });

    await fsPromises.mkdir(resolvedTargetDir, {recursive: true});

    const realRoot = await fsPromises.realpath(resolvedTargetDir);

    // Phase 2: write directories and regular files first so symlinks/hardlinks cannot redirect writes.
    for (const entry of planned) {
        if (entry.normalized === '.') continue;

        if (entry.type === 'directory') {
            await fsPromises.mkdir(entry.destination, {recursive: true})
        } else if (entry.type === 'file') {
            await fsPromises.mkdir(path.dirname(entry.destination), {recursive: true});

            const parentReal = await fsPromises.realpath(path.dirname(entry.destination));

            if (!isPathInside(realRoot, parentReal, true)) {
                throw createInstallError(`archive entry "${entry.name}" resolved outside target directory`, {
                    code: 'symlink-escape',
                    step: 'unpack'
                })
            }

            await fsPromises.writeFile(entry.destination, entry.data);

            if (process.platform !== 'win32' && entry.mode) {
                await fsPromises.chmod(entry.destination, entry.mode & 0o777)
            }
        }
    }

    // Phase 3: create validated internal symlinks/hardlinks and verify their resolved targets stay inside `realRoot`.
    for (const entry of planned) {
        if (entry.type !== 'symlink' && entry.type !== 'hardlink') continue;

        await fsPromises.mkdir(path.dirname(entry.destination), {recursive: true});

        if (entry.type === 'symlink') {
            await fsPromises.symlink(entry.linkname, entry.destination);

            try {
                const resolvedLink = await fsPromises.realpath(entry.destination);

                if (!isPathInside(realRoot, resolvedLink, false)) {
                    throw createInstallError(`archive symlink "${entry.name}" escapes target directory`, {
                        code: 'symlink-escape',
                        step: 'unpack'
                    })
                }
            } catch (error) {
                if (error.code === 'symlink-escape') throw error;

                // Dangling symlinks inside archives are refused so they cannot later be pointed outside.
                throw createInstallError(`archive symlink "${entry.name}" points to missing target "${entry.linkname}"`, {
                    code: 'symlink-escape',
                    step: 'unpack'
                })
            }
        } else {
            const hardTarget = path.resolve(resolvedTargetDir, entry.linkname.replace(/\\/g, '/'));
            const realHard   = await fsPromises.realpath(hardTarget);

            if (!isPathInside(realRoot, realHard, false)) {
                throw createInstallError(`archive hardlink "${entry.name}" escapes target directory`, {
                    code: 'symlink-escape',
                    step: 'unpack'
                })
            }

            await fsPromises.link(realHard, entry.destination)
        }
    }
}

/**
 * @summary Audits every entry of a `.tar.bz2`/`.tar.xz` archive using `tar -tvf` and verifies
 * post-extraction realpath containment when system `tar` is required for bzip2/xz decompression.
 * @param {String}   archivePath
 * @param {String}   targetDir
 * @param {Function} [execFileImpl=execFileAsync]
 * @returns {Promise<void>}
 * @private
 */
async function extractExternalTarSafe(archivePath, targetDir, execFileImpl = execFileAsync) {
    let listing;

    try {
        ({stdout: listing} = await execFileImpl('tar', ['-tvf', archivePath]))
    } catch (error) {
        throw createInstallError(`failed to inspect archive: ${error.message}`, {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    const lines = String(listing || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);

    if (lines.length === 0) {
        throw createInstallError('archive contains no entries', {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    for (const line of lines) {
        const
            isSymlink  = line.startsWith('l'),
            isHardlink = line.startsWith('h');

        if (isSymlink) {
            const arrowIdx = line.lastIndexOf(' -> ');

            if (arrowIdx === -1) {
                throw createInstallError(`unparseable symlink entry "${line}"`, {code: 'symlink-escape', step: 'unpack'})
            }

            const
                target        = line.slice(arrowIdx + 4).trim(),
                before        = line.slice(0, arrowIdx).trim(),
                entryName     = before.split(/\s+/).pop(),
                {destination} = resolveSafeArchiveEntryPath(targetDir, entryName);

            assertSafeLinkTarget(targetDir, destination, target, false)
        } else if (isHardlink) {
            const linkIdx = line.lastIndexOf(' link to ');

            if (linkIdx === -1) {
                throw createInstallError(`unparseable hardlink entry "${line}"`, {code: 'symlink-escape', step: 'unpack'})
            }

            const
                target        = line.slice(linkIdx + 9).trim(),
                before        = line.slice(0, linkIdx).trim(),
                entryName     = before.split(/\s+/).pop(),
                {destination} = resolveSafeArchiveEntryPath(targetDir, entryName);

            assertSafeLinkTarget(targetDir, destination, target, true)
        } else {
            const parts     = line.split(/\s+/),
                  entryName = parts.slice(8).join(' ') || parts[parts.length - 1];

            resolveSafeArchiveEntryPath(targetDir, entryName)
        }
    }

    await fsPromises.mkdir(targetDir, {recursive: true});

    try {
        await execFileImpl('tar', ['-xf', archivePath, '-C', targetDir])
    } catch (error) {
        throw createInstallError(`failed to unpack archive: ${error.message}`, {
            code: 'broken-archive',
            step: 'unpack'
        })
    }

    await assertTreeContained(targetDir)
}

/**
 * @summary Recursively walks `rootDir` verifying that every file and symlink resolves strictly
 * inside `rootDir`'s canonical `realpath`.
 * @param {String} rootDir
 * @returns {Promise<void>}
 */
export async function assertTreeContained(rootDir) {
    const realRoot = await fsPromises.realpath(rootDir);

    const walk = async dir => {
        const dirents = await fsPromises.readdir(dir, {withFileTypes: true});

        for (const dirent of dirents) {
            const fullPath = path.join(dir, dirent.name);

            if (dirent.isSymbolicLink()) {
                let realTarget;

                try {
                    realTarget = await fsPromises.realpath(fullPath)
                } catch {
                    throw createInstallError(`symlink "${dirent.name}" points outside or to missing target`, {
                        code: 'symlink-escape',
                        step: 'unpack'
                    })
                }

                if (!isPathInside(realRoot, realTarget, false)) {
                    throw createInstallError(`symlink "${dirent.name}" resolves outside install directory`, {
                        code: 'symlink-escape',
                        step: 'unpack'
                    })
                }
            } else if (dirent.isDirectory()) {
                await walk(fullPath)
            }
        }
    };

    await walk(realRoot)
}

/**
 * @summary Safely unpacks a downloaded binary archive or raw executable into `targetDir`.
 * @param {Object}        options
 * @param {Buffer}        options.archiveBuffer
 * @param {String|null}   [options.archivePath=null] Disk path when external `tar` is needed (`.tar.bz2`/`.tar.xz`).
 * @param {String}        [options.cmd='']           Relative executable path (required for `raw` format).
 * @param {Function}      [options.execFileImpl]
 * @param {String}        options.format             `'tar.gz'|'tar.bz2'|'tar.xz'|'zip'|'raw'`
 * @param {String}        options.targetDir
 * @returns {Promise<void>}
 */
export async function extractArchiveSafe({
    archiveBuffer,
    archivePath  = null,
    cmd          = '',
    execFileImpl = execFileAsync,
    format,
    targetDir
}) {
    if (format === 'raw') {
        const {destination} = resolveSafeArchiveEntryPath(targetDir, cmd);

        await fsPromises.mkdir(path.dirname(destination), {recursive: true});
        await fsPromises.writeFile(destination, archiveBuffer);

        if (process.platform !== 'win32') {
            await fsPromises.chmod(destination, 0o755)
        }

        return
    }

    if (format === 'tar.gz') {
        let tarBuffer;

        try {
            tarBuffer = zlib.gunzipSync(archiveBuffer)
        } catch (error) {
            throw createInstallError(`corrupt gzip archive: ${error.message}`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        const entries = parseTarEntries(tarBuffer);

        await materializeSafeEntries(entries, targetDir);
        return
    }

    if (format === 'zip') {
        const entries = parseZipEntries(archiveBuffer);

        await materializeSafeEntries(entries, targetDir);
        return
    }

    if (format === 'tar.bz2' || format === 'tar.xz') {
        if (!archivePath) {
            throw createInstallError(`archivePath is required for ${format} extraction`, {
                code: 'broken-archive',
                step: 'unpack'
            })
        }

        await extractExternalTarSafe(archivePath, targetDir, execFileImpl);
        return
    }

    throw createInstallError(`unsupported archive format "${format}"`, {
        code: 'broken-archive',
        step: 'unpack'
    })
}

/**
 * @summary Verifies that `cmd` resolves to an existing regular file strictly inside `installDir`
 * (including after symlink resolution), marks it executable on POSIX, and returns its canonical path.
 * @param {String} installDir
 * @param {String} cmd
 * @returns {Promise<{command: String, relativeCmd: String}>}
 */
export async function verifyExtractedCommand(installDir, cmd) {
    const
        {destination, normalized} = resolveSafeArchiveEntryPath(installDir, cmd),
        realRoot                  = await fsPromises.realpath(installDir);

    if (normalized === '.') {
        throw createInstallError('command path cannot point to the install root itself', {
            code: 'invalid-command',
            step: 'verify-command'
        })
    }

    let realCmd;

    try {
        realCmd = await fsPromises.realpath(destination)
    } catch {
        throw createInstallError(`command "${cmd}" not found inside install directory`, {
            code: 'command-not-found',
            step: 'verify-command'
        })
    }

    if (!isPathInside(realRoot, realCmd, false)) {
        throw createInstallError(`command "${cmd}" resolves outside install directory`, {
            code: 'command-escape',
            step: 'verify-command'
        })
    }

    const stat = await fsPromises.stat(realCmd);

    if (!stat.isFile()) {
        throw createInstallError(`command "${cmd}" is not a regular file`, {
            code: 'invalid-command',
            step: 'verify-command'
        })
    }

    if (process.platform !== 'win32' && (stat.mode & 0o111) === 0) {
        await fsPromises.chmod(realCmd, (stat.mode & 0o777) | 0o755)
    }

    return {
        command    : realCmd,
        relativeCmd: path.relative(realRoot, realCmd)
    }
}

/**
 * @summary Splits and validates an exact-version npm package specifier (`name@version` or
 * `@scope/name@version`), rejecting unpinned tags (`latest`, `next`) or semver ranges (`^`, `~`, `*`).
 * @param {String}      rawSpec
 * @param {String|null} [fallbackVersion=null]
 * @returns {{name: String, spec: String, version: String}}
 */
export function normalizeNpxPackageSpec(rawSpec, fallbackVersion = null) {
    if (typeof rawSpec !== 'string' || !rawSpec.trim()) {
        throw createInstallError('npx package specifier must be a non-empty string', {
            code: 'invalid-package-spec',
            step: 'validate'
        })
    }

    const
        trimmed = rawSpec.trim(),
        atIdx   = trimmed.startsWith('@') ? trimmed.indexOf('@', 1) : trimmed.indexOf('@'),
        name    = atIdx === -1 ? trimmed : trimmed.slice(0, atIdx),
        version = (atIdx === -1 ? fallbackVersion : trimmed.slice(atIdx + 1))?.trim() ?? '';

    if (!name || !version || /^(latest|next|canary|beta|alpha)$/i.test(version) || /[*^~<>|\s]/.test(version)) {
        throw createInstallError(`npx package "${rawSpec}" must pin an exact version`, {
            code: 'unpinned-package-version',
            step: 'validate'
        })
    }

    return {name, spec: `${name}@${version}`, version}
}

/**
 * @summary Splits and validates an exact-version Python package specifier for `uv`, accepting
 * `name==version` or `name@version` (converting `@` to `==` for `uv pip install`).
 * @param {String}      rawSpec
 * @param {String|null} [fallbackVersion=null]
 * @returns {{name: String, spec: String, version: String}}
 */
export function normalizeUvxPackageSpec(rawSpec, fallbackVersion = null) {
    if (typeof rawSpec !== 'string' || !rawSpec.trim()) {
        throw createInstallError('uvx package specifier must be a non-empty string', {
            code: 'invalid-package-spec',
            step: 'validate'
        })
    }

    const trimmed = rawSpec.trim();
    let   name, version;

    if (trimmed.includes('==')) {
        const idx = trimmed.indexOf('==');

        name    = trimmed.slice(0, idx).trim();
        version = trimmed.slice(idx + 2).trim()
    } else if (trimmed.includes('@')) {
        const idx = trimmed.indexOf('@');

        name    = trimmed.slice(0, idx).trim();
        version = trimmed.slice(idx + 1).trim()
    } else {
        name    = trimmed;
        version = fallbackVersion?.trim() ?? ''
    }

    if (!name || !version || /^(latest|next)$/i.test(version) || /[*^~<>|\s]/.test(version)) {
        throw createInstallError(`uvx package "${rawSpec}" must pin an exact version`, {
            code: 'unpinned-package-version',
            step: 'validate'
        })
    }

    return {name, spec: `${name}==${version}`, version}
}

/**
 * @summary Scans `<installDir>/node_modules` for packages declaring `preinstall`, `install`, or
 * `postinstall` lifecycle scripts so callers can obtain explicit user agreement before running any.
 * @param {String} installDir
 * @returns {Promise<Array<{package: String, scripts: Object<String, String>, version: String|null}>>}
 */
export async function scanNodeModulesLifecycleScripts(installDir) {
    const
        nodeModulesDir = path.join(installDir, 'node_modules'),
        findings       = [];

    if (!fs.existsSync(nodeModulesDir)) return findings;

    const inspectPackageDir = async pkgDir => {
        const pkgJsonPath = path.join(pkgDir, 'package.json');

        try {
            const
                raw     = await fsPromises.readFile(pkgJsonPath, 'utf8'),
                pkgJson = JSON.parse(raw),
                scripts = pkgJson?.scripts;

            if (scripts && typeof scripts === 'object') {
                const matched = {};

                for (const key of LIFECYCLE_SCRIPTS) {
                    if (typeof scripts[key] === 'string' && scripts[key].trim().length > 0) {
                        matched[key] = scripts[key].trim()
                    }
                }

                if (Object.keys(matched).length > 0) {
                    findings.push({
                        package: pkgJson.name ?? path.basename(pkgDir),
                        scripts: matched,
                        version: pkgJson.version ?? null
                    })
                }
            }
        } catch {
            // Skip non-package directories
        }

        const nested = path.join(pkgDir, 'node_modules');

        if (fs.existsSync(nested)) {
            await walkNodeModules(nested)
        }
    };

    const walkNodeModules = async dir => {
        const dirents = await fsPromises.readdir(dir, {withFileTypes: true});

        for (const dirent of dirents) {
            if (dirent.name === '.bin' || dirent.name.startsWith('.')) continue;

            const full = path.join(dir, dirent.name);

            if (dirent.name.startsWith('@') && dirent.isDirectory()) {
                const scoped = await fsPromises.readdir(full, {withFileTypes: true});

                for (const sub of scoped) {
                    if (sub.isDirectory() || sub.isSymbolicLink()) {
                        await inspectPackageDir(path.join(full, sub.name))
                    }
                }
            } else if (dirent.isDirectory() || dirent.isSymbolicLink()) {
                await inspectPackageDir(full)
            }
        }
    };

    await walkNodeModules(nodeModulesDir);

    return findings.sort((a, b) => a.package.localeCompare(b.package))
}

/**
 * @summary Resolves the installed npm package's executable `bin` inside `<installDir>/node_modules`,
 * verifying that the resolved executable stays strictly inside `<installDir>`.
 * @param {String} installDir
 * @param {String} packageName
 * @returns {Promise<{binName: String, command: String, relativeCmd: String}>}
 */
export async function resolveNpxBinCommand(installDir, packageName) {
    const
        realRoot    = await fsPromises.realpath(installDir),
        pkgDir      = path.join(realRoot, 'node_modules', ...packageName.split('/')),
        pkgJsonPath = path.join(pkgDir, 'package.json');

    let pkgJson;

    try {
        pkgJson = JSON.parse(await fsPromises.readFile(pkgJsonPath, 'utf8'))
    } catch {
        throw createInstallError(`installed package "${packageName}" is missing package.json`, {
            code: 'command-not-found',
            step: 'verify-command'
        })
    }

    const
        unscoped = packageName.includes('/') ? packageName.split('/').pop() : packageName,
        binField = pkgJson.bin;

    let binName, binRel;

    if (typeof binField === 'string') {
        binName = unscoped;
        binRel  = binField
    } else if (binField && typeof binField === 'object') {
        const keys = Object.keys(binField);

        if (keys.length === 0) {
            throw createInstallError(`package "${packageName}" declares no executable bin`, {
                code: 'command-not-found',
                step: 'verify-command'
            })
        }

        binName = Object.hasOwn(binField, unscoped) ? unscoped : keys[0];
        binRel  = binField[binName]
    } else {
        throw createInstallError(`package "${packageName}" declares no executable bin`, {
            code: 'command-not-found',
            step: 'verify-command'
        })
    }

    const
        binCandidate = path.join(realRoot, 'node_modules', '.bin', process.platform === 'win32' ? `${binName}.cmd` : binName),
        directTarget = path.resolve(pkgDir, binRel),
        chosenPath   = fs.existsSync(binCandidate) ? binCandidate : directTarget;

    let realBin;

    try {
        realBin = await fsPromises.realpath(chosenPath)
    } catch {
        throw createInstallError(`bin "${binName}" for "${packageName}" was not found`, {
            code: 'command-not-found',
            step: 'verify-command'
        })
    }

    if (!isPathInside(realRoot, realBin, false)) {
        throw createInstallError(`bin "${binName}" resolves outside install directory`, {
            code: 'command-escape',
            step: 'verify-command'
        })
    }

    if (process.platform !== 'win32') {
        const stat = await fsPromises.stat(realBin);

        if ((stat.mode & 0o111) === 0) {
            await fsPromises.chmod(realBin, (stat.mode & 0o777) | 0o755)
        }
    }

    return {
        binName,
        command    : fs.existsSync(binCandidate) ? binCandidate : realBin,
        relativeCmd: path.relative(realRoot, fs.existsSync(binCandidate) ? binCandidate : realBin)
    }
}

/**
 * @summary Resolves the installed executable inside an isolated `uv` virtual environment
 * (`<installDir>/.venv/bin/` or `.venv/Scripts/`) and verifies realpath containment.
 * @param {String}      installDir
 * @param {String}      packageName
 * @param {String|null} [explicitCmd=null]
 * @returns {Promise<{command: String, relativeCmd: String}>}
 */
export async function resolveUvxBinCommand(installDir, packageName, explicitCmd = null) {
    const
        realRoot   = await fsPromises.realpath(installDir),
        binDirName = process.platform === 'win32' ? 'Scripts' : 'bin',
        venvBinDir = path.join(realRoot, '.venv', binDirName),
        candidates = [
            explicitCmd,
            packageName,
            packageName.replace(/_/g, '-'),
            packageName.replace(/-/g, '_')
        ].filter(Boolean);

    for (const candidate of candidates) {
        const fileName = process.platform === 'win32' && !candidate.endsWith('.exe') ? `${candidate}.exe` : candidate,
              fullPath = path.join(venvBinDir, fileName);

        if (!fs.existsSync(fullPath)) continue;

        const realCmd = await fsPromises.realpath(fullPath);

        if (!isPathInside(realRoot, realCmd, false)) {
            throw createInstallError(`uvx command "${candidate}" resolves outside install directory`, {
                code: 'command-escape',
                step: 'verify-command'
            })
        }

        return {
            command    : fullPath,
            relativeCmd: path.relative(realRoot, fullPath)
        }
    }

    throw createInstallError(`could not locate executable for uvx package "${packageName}" inside .venv`, {
        code: 'command-not-found',
        step: 'verify-command'
    })
}

/**
 * @summary Rewrites staging-directory interpreter paths embedded inside an isolated Python `.venv`
 * (`pyvenv.cfg` and regular text console launchers under `.venv/bin` or `.venv/Scripts`) to the
 * promoted version directory before atomic rename so console entry points launch cleanly after the
 * staging directory disappears. Upgrades overlong or space-containing POSIX `#!` interpreter lines
 * to the standard `#!/bin/sh` Python polyglot so kernels never reject deep install roots.
 * @param {String} stageDir
 * @param {String} finalVersionDir
 * @returns {Promise<void>}
 */
export async function relocateVenvScripts(stageDir, finalVersionDir) {
    const
        resolvedStage  = path.resolve(stageDir),
        realStage      = await fsPromises.realpath(stageDir),
        realParent     = await fsPromises.realpath(path.dirname(finalVersionDir)),
        canonicalFinal = path.join(realParent, path.basename(finalVersionDir)),
        prefixes       = [...new Set([
            realStage,
            resolvedStage,
            realStage.replace(/\\/g, '/'),
            resolvedStage.replace(/\\/g, '/')
        ])].filter(Boolean).sort((a, b) => b.length - a.length),
        venvDir        = path.join(realStage, '.venv'),
        rewriteText    = text => {
            let updated = text;

            for (const prefix of prefixes) {
                if (updated.includes(prefix)) {
                    const replacement = prefix.includes('/') && canonicalFinal.includes('\\')
                        ? canonicalFinal.replace(/\\/g, '/')
                        : canonicalFinal;

                    updated = updated.split(prefix).join(replacement)
                }
            }

            return updated
        };

    if (!fs.existsSync(venvDir)) return;

    const pyvenvCfg = path.join(venvDir, 'pyvenv.cfg');

    if (fs.existsSync(pyvenvCfg)) {
        const stat = await fsPromises.lstat(pyvenvCfg);

        if (stat.isFile()) {
            const
                raw     = await fsPromises.readFile(pyvenvCfg, 'utf8'),
                updated = rewriteText(raw);

            if (updated !== raw) {
                await fsPromises.writeFile(pyvenvCfg, updated, 'utf8')
            }
        }
    }

    const
        binDirs        = ['bin', 'Scripts'].map(name => path.join(venvDir, name)).filter(dir => fs.existsSync(dir)),
        finalBinPrefix = `${canonicalFinal}/.venv/bin/`;

    for (const binDir of binDirs) {
        const dirents = await fsPromises.readdir(binDir, {withFileTypes: true});

        for (const dirent of dirents) {
            if (!dirent.isFile()) continue;

            const
                filePath = path.join(binDir, dirent.name),
                rawBuf   = await fsPromises.readFile(filePath);

            // Skip empty or binary executables (Mach-O/ELF/PE wrappers contain NUL bytes)
            if (rawBuf.length === 0 || rawBuf.includes(0)) continue;

            const raw     = rawBuf.toString('utf8');
            let   updated = rewriteText(raw);

            if (process.platform !== 'win32' && updated.startsWith('#!')) {
                const
                    nlIdx     = updated.indexOf('\n'),
                    firstLine = (nlIdx === -1 ? updated : updated.slice(0, nlIdx)).replace(/\r$/, ''),
                    rest      = nlIdx === -1 ? '' : updated.slice(nlIdx + 1),
                    shebang   = firstLine.slice(2).trim();

                if (shebang.startsWith(finalBinPrefix) &&
                    (Buffer.byteLength(firstLine, 'utf8') > 120 || shebang.includes(' '))) {
                    const
                        afterPrefix = shebang.slice(finalBinPrefix.length),
                        wsIdx       = afterPrefix.search(/\s/),
                        exeName     = wsIdx === -1 ? afterPrefix : afterPrefix.slice(0, wsIdx),
                        extraArgs   = wsIdx === -1 ? '' : afterPrefix.slice(wsIdx).trim(),
                        execPath    = `${finalBinPrefix}${exeName}`,
                        quotedExec  = `'${execPath.replace(/'/g, "'\\''")}'`,
                        polyglot    = `#!/bin/sh\n'''exec' ${quotedExec}${extraArgs ? ` ${extraArgs}` : ''} "$0" "$@"\n' '''\n`;

                    updated = `${polyglot}${rest}`
                }
            }

            if (updated !== raw) {
                const stat = await fsPromises.stat(filePath);

                await fsPromises.writeFile(filePath, updated, {encoding: 'utf8', mode: stat.mode & 0o777});

                if (process.platform !== 'win32') {
                    await fsPromises.chmod(filePath, stat.mode & 0o777)
                }
            }
        }
    }
}
