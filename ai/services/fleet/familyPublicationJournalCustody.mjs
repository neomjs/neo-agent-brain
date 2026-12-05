import fs                                from 'node:fs';
import path                              from 'node:path';
import {holdFileLease}                   from '../../daemons/shared/fileLease.mjs';
import {writeFileAtomicSync}             from '../shared/atomicFileWrite.mjs';
import {stringifyCanonicalJson}          from '../shared/canonicalJson.mjs';
import {isIdentityPublicationIdentifier} from '../shared/identityPublicationOperation.mjs';
import {normalizeExpectedPlaneTarget}    from './mcpWireParsing.mjs';

/**
 * @module ai/services/fleet/familyPublicationJournalCustody
 * @summary Neo-free owner custody and provisioning-time initialization for Fleet's durable family
 * publication journal (`publication-intents.json`). Kept free of `neo.mjs` runtime imports so
 * standalone host provisioning (`familyPublicationProvisioning.mjs`) can initialize custody once
 * during verifier-first trust provisioning while runtime journal opens stay strictly fail-closed.
 */

export const JOURNAL_VERSION = 1;

const
    exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    refused = code => Object.assign(new Error('Family publication journal refused: ' + code), {code});

/**
 * @summary Reads only a regular owner-only journal file protected by the journal lease.
 * @param {String} file Absolute path to `publication-intents.json`.
 * @param {Number} uid Expected numeric owner UID.
 * @returns {Object} Parsed canonical journal state.
 */
export function readJournal(file, uid) {
    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077)) throw refused('journal-custody-unproved');
        const contents = fs.readFileSync(fd, 'utf8');
        const state    = JSON.parse(contents);
        if (contents !== stringifyCanonicalJson(state) + '\n') throw refused('journal-invalid');
        return state;
    } catch (error) {
        if (error.code === 'journal-custody-unproved' || error.code === 'journal-invalid') throw error;
        throw refused(error.code === 'ENOENT' ? 'journal-missing' : 'journal-unreadable');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

/**
 * @summary Validates the top-level journal binding header against the independently held target and issuer.
 * @param {Object} state Parsed journal JSON.
 * @param {Object} target Normalized `{planeId, dataRoot}`.
 * @param {String} issuer Expected stable publication issuer.
 */
export function assertJournalHeader(state, target, issuer) {
    if (!exact(state, ['version', 'target', 'issuer', 'entries']) || state.version !== JOURNAL_VERSION ||
        !exact(state.target, ['planeId', 'dataRoot']) || state.target.planeId !== target.planeId ||
        state.target.dataRoot !== target.dataRoot || state.issuer !== issuer || !Array.isArray(state.entries)) {
        throw refused('journal-invalid');
    }
}

/**
 * @summary Provisioning-time initializer for Fleet's durable family publication journal.
 * Establishes `publication-intents.json` once inside an owner-only (`0o700`) directory under the
 * journal lease. Re-running against an already valid journal for the same `(target, issuer)` is
 * idempotent; a corrupt, foreign-owned, or mismatched journal fails closed without modification.
 * Runtime callers must use `openFamilyPublicationJournal` and never auto-create missing custody.
 * @param {Object} options
 * @param {String} options.directory Existing or creatable absolute owner-controlled custody directory.
 * @param {Object} options.target Independently held planeId and dataRoot.
 * @param {String} options.issuer Stable publication issuer.
 * @param {Number} [options.uid=process.getuid?.()] Expected numeric owner UID.
 * @returns {Readonly<{file: String, state: 'initialized'|'already-initialized'}>}
 */
export function initializeFamilyPublicationJournal({directory, target, issuer, uid = process.getuid?.()} = {}) {
    target = normalizeExpectedPlaneTarget(target);
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !target || !isIdentityPublicationIdentifier(issuer) ||
        !Number.isInteger(uid)) throw refused('invalid-journal-binding');

    if (fs.existsSync(directory)) {
        const dirStat = fs.lstatSync(directory);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077)) {
            throw refused('journal-custody-unproved');
        }
    } else {
        fs.mkdirSync(directory, {recursive: true, mode: 0o700});
        fs.chmodSync(directory, 0o700);
    }

    const file  = path.join(directory, 'publication-intents.json');
    const lease = holdFileLease({directory, filename: 'publication-intents.lock', owner: 'fleet-family-publication', uid});
    try {
        try {
            const state = readJournal(file, uid);
            assertJournalHeader(state, target, issuer);
            return Object.freeze({file, state: 'already-initialized'});
        } catch (error) {
            if (error?.code !== 'journal-missing') throw error;
        }
        const initial = {
            version: JOURNAL_VERSION,
            target : {planeId: target.planeId, dataRoot: target.dataRoot},
            issuer,
            entries: []
        };
        lease.assertCurrent();
        writeFileAtomicSync(file, stringifyCanonicalJson(initial) + '\n', {fsync: true, mode: 0o600});
        return Object.freeze({file, state: 'initialized'});
    } finally {
        lease.release();
    }
}

/**
 * @summary Read-only verification of existing journal custody on a previously bound plane.
 * Never creates a missing directory or replacement journal file; missing, corrupt, foreign-owned,
 * or target/issuer-mismatched custody fails closed.
 * @param {Object} options
 * @param {String} options.directory Absolute owner-controlled custody directory.
 * @param {Object} options.target Independently held planeId and dataRoot.
 * @param {String} options.issuer Stable publication issuer.
 * @param {Number} [options.uid=process.getuid?.()] Expected numeric owner UID.
 * @returns {Readonly<{file: String, state: 'verified'}>}
 */
export function verifyFamilyPublicationJournalCustody({directory, target, issuer, uid = process.getuid?.()} = {}) {
    target = normalizeExpectedPlaneTarget(target);
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !target || !isIdentityPublicationIdentifier(issuer) ||
        !Number.isInteger(uid)) throw refused('invalid-journal-binding');

    let dirStat;
    try {
        dirStat = fs.lstatSync(directory);
    } catch (error) {
        throw refused(error?.code === 'ENOENT' ? 'journal-missing' : 'journal-custody-unproved');
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077) ||
        fs.realpathSync(directory) !== path.resolve(directory)) {
        throw refused('journal-custody-unproved');
    }

    const file  = path.join(directory, 'publication-intents.json');
    const state = readJournal(file, uid);
    assertJournalHeader(state, target, issuer);
    return Object.freeze({file, state: 'verified'});
}
