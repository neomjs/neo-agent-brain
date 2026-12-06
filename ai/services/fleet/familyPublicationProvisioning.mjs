import crypto                                 from 'node:crypto';
import fs                                     from 'node:fs';
import path                                   from 'node:path';
import {acquireFileLease, FileLeaseHeldError} from '../../daemons/shared/fileLease.mjs';
import {stringifyCanonicalJson}               from '../shared/canonicalJson.mjs';
import {familyLineageHead}                    from '../shared/identityPublicationKeys.mjs';
import {isIdentityPublicationIdentifier}      from '../shared/identityPublicationOperation.mjs';
import {
    compileFoundingFamilySeed,
    isFoundingInput
}                                             from '../../graph/identityFoundingSeed.mjs';
import {
    compileIdentityPublicationBoot,
    decodeIdentityPublicationBootJson
}                                             from '../memory-core/helpers/identityPublicationBoot.mjs';
import {
    initializeFamilyPublicationJournal,
    verifyFamilyPublicationJournalCustody
}                                             from './familyPublicationJournalCustody.mjs';
import {persistSetupRecord}                   from './hostEffects.mjs';
import {normalizeExpectedPlaneTarget}         from './mcpWireParsing.mjs';
import {
    describeBinding,
    isSetupRunId,
    readSetupRecord,
    setupRecordPath,
    withClass9
}                                             from './setupRunRecord.mjs';

/**
 * @module ai/services/fleet/familyPublicationProvisioning
 * @summary Resumable two-phase verifier-first provisioning for Fleet's dedicated class-9 identity
 * publication trust. Persists `class9.reserve` and `class9.generate` dispatch records inside the
 * authoritative original host setup record (`setupRoot` + `originRunId`), enforces owner-only private
 * custody (`0o700` dir, `0o600` file, `O_NOFOLLOW`, UID) with SPKI pair-checks, serializes create-once
 * decisions through `fileLease.mjs`, and verifies consumed agreement at Memory Core before completion.
 */

export const PUBLICATION_SIGNER_SECRET_NAME    = 'fleet-identity-publication-signer.json';
export const PUBLICATION_SIGNER_CONTAINER_PATH = '/run/secrets/fleet-identity-publication-signer';
export const DEFAULT_PUBLICATION_ISSUER        = 'fleet-family-publisher';

const
    CUSTODY_VERSION  = 1,
    CUSTODY_KEYS     = ['issuer', 'kid', 'privateKey', 'target', 'version'],
    RESERVATION_KEYS = ['attemptId', 'kid', 'originRunId'],
    BASE64URL_RE     = /^[A-Za-z0-9_-]+$/,
    FINGERPRINT_RE   = /^sha256:[a-f0-9]{64}$/,
    SAFE_CODE_RE     = /^[a-z0-9][a-z0-9-]{0,63}$/;

const hasExactKeys = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

const validAttemptId = value => typeof value === 'string' && value.length > 0 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);

const safeCode   = (value, fallback) => typeof value === 'string' && SAFE_CODE_RE.test(value) ? value : fallback;
const codedError = (message, code) => Object.assign(new Error(message), {code});
const isSafeNode = (stat, uid, isDir) => !stat.isSymbolicLink() && (isDir ? stat.isDirectory() : stat.isFile()) && stat.uid === uid && !(stat.mode & 0o077);

const planeTarget = value => value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).every(k => k === 'planeId' || k === 'dataRoot' || k === 'endpoint')
    ? normalizeExpectedPlaneTarget({planeId: value.planeId, dataRoot: value.dataRoot}) : null;

const sameTarget = (left, right) => {
    const a = normalizeExpectedPlaneTarget(left), b = normalizeExpectedPlaneTarget(right);
    return Boolean(a && b && a.planeId === b.planeId && a.dataRoot === b.dataRoot);
};

const validCustodyBinding = (filePath, target, issuer, kid, uid) => {
    const normalized = normalizeExpectedPlaneTarget(target);
    return typeof filePath === 'string' && path.isAbsolute(filePath) && normalized &&
        isIdentityPublicationIdentifier(issuer) && isIdentityPublicationIdentifier(kid) && Number.isInteger(uid)
        ? normalized : null;
};

const reservationsEqual = (left, right) => hasExactKeys(left, RESERVATION_KEYS) && hasExactKeys(right, RESERVATION_KEYS) &&
    left.attemptId === right.attemptId && left.kid === right.kid && left.originRunId === right.originRunId;

const readClass9Section = record => ({
    current: record?.class9?.current ? structuredClone(record.class9.current) : null,
    ...(record?.class9?.failure ? {failure: structuredClone(record.class9.failure)} : {}),
    retired: Array.isArray(record?.class9?.retired) ? structuredClone(record.class9.retired) : []
});

const attemptMatchesLineage = (attempt, lineage, target) => Boolean(
    attempt && sameTarget(attempt.target, target) && attempt.issuer === lineage.issuer &&
    attempt.attemptId === lineage.reservation.attemptId && attempt.kid === lineage.reservation.kid &&
    attempt.originRunId === lineage.reservation.originRunId
);

function defaultGenerateKeyPair() {
    return crypto.generateKeyPairSync('ed25519').privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
}

/**
 * @summary Computes the expected MC lineage head for a reserved (`fingerprint: null`) or bound generation.
 * @param {Object} options
 * @returns {String}
 */
export function expectedLineageHead({target, issuer, attemptId, kid, originRunId, fingerprint = null}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (!normalized) throw new TypeError('expectedLineageHead: invalid target.');
    return familyLineageHead({fingerprint, issuer, planeId: normalized.planeId, reservation: {attemptId, kid, originRunId}});
}

/**
 * @summary Builds and validates canonical phase-1 (`publicKey: null`) or phase-2 bound-trust verifier boot JSON.
 * @param {Object} options
 * @returns {String}
 */
export function buildBootDescriptor({target, issuer, attemptId, kid, originRunId, publicKey = null}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (!normalized) throw new TypeError('buildBootDescriptor: invalid target.');
    const canonical = stringifyCanonicalJson({
        issuer,
        reservation: {attemptId, kid, originRunId},
        target     : {dataRoot: normalized.dataRoot, planeId: normalized.planeId},
        trust      : publicKey === null ? null : [{kid, publicKey}],
        version    : 1
    });
    compileIdentityPublicationBoot(canonical, normalized);
    return canonical;
}

/**
 * @summary Validates an Ed25519 PKCS8 DER private key (base64url) and derives its SPKI DER public key,
 * canonical `sha256:<hex>` fingerprint, and a live sign/verify pair-check proof.
 * @param {String} privateKeyDerBase64Url
 * @returns {Readonly<{publicKey: String, fingerprint: String}>|null}
 */
export function deriveEd25519Spki(privateKeyDerBase64Url) {
    if (typeof privateKeyDerBase64Url !== 'string' || !BASE64URL_RE.test(privateKeyDerBase64Url)) return null;
    try {
        const der = Buffer.from(privateKeyDerBase64Url, 'base64url');
        if (!der.length || der.toString('base64url') !== privateKeyDerBase64Url) return null;
        const privateKey = crypto.createPrivateKey({key: der, format: 'der', type: 'pkcs8'});
        if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519' ||
            !privateKey.export({format: 'der', type: 'pkcs8'}).equals(der)) return null;

        const publicKeyObj = crypto.createPublicKey(privateKey);
        if (publicKeyObj.type !== 'public' || publicKeyObj.asymmetricKeyType !== 'ed25519') return null;
        const spkiDer = publicKeyObj.export({format: 'der', type: 'spki'});
        const probe   = crypto.randomBytes(32);
        if (!crypto.verify(null, probe, publicKeyObj, crypto.sign(null, probe, privateKey))) return null;

        return Object.freeze({
            fingerprint: `sha256:${crypto.createHash('sha256').update(spkiDer).digest('hex')}`,
            publicKey  : spkiDer.toString('base64url')
        });
    } catch { return null; }
}

/**
 * @summary Inspects and pair-checks the owner-only private signing custody file on disk without exposing
 * private key material (`0o700` dir, `0o600` file, `O_NOFOLLOW`, owner UID, canonical JSON, SPKI match).
 * @param {Object} options
 * @returns {Readonly<Object>}
 */
export function inspectPrivateCustodyFile({filePath, expectedTarget, expectedIssuer, expectedKid, expectedFingerprint = null, expectedPublicKey = null, uid = process.getuid?.()} = {}) {
    const fail = (state, code) => Object.freeze({code, state}), target = validCustodyBinding(filePath, expectedTarget, expectedIssuer, expectedKid, uid);
    if (!target) return fail('invalid', 'custody-binding-invalid');

    try {
        if (!isSafeNode(fs.lstatSync(path.dirname(filePath)), uid, true)) return fail('invalid', 'custody-mode-unsafe');
    } catch (error) {
        return fail(error?.code === 'ENOENT' ? 'missing' : 'invalid', error?.code === 'ENOENT' ? 'custody-missing' : 'custody-dir-unreadable');
    }

    let fd, raw;
    try {
        fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        if (!isSafeNode(fs.fstatSync(fd), uid, false)) return fail('invalid', 'custody-mode-unsafe');
        raw = fs.readFileSync(fd, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return fail('missing', 'custody-missing');
        return fail('invalid', error?.code === 'ELOOP' ? 'custody-mode-unsafe' : 'custody-unreadable');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }

    let parsed;
    try {
        parsed = JSON.parse(raw.trim());
        const canonical = stringifyCanonicalJson(parsed);
        if (raw !== canonical && raw !== canonical + '\n') throw new Error();
    } catch { return fail('invalid', 'custody-invalid'); }

    if (!hasExactKeys(parsed, CUSTODY_KEYS) || parsed.version !== CUSTODY_VERSION) return fail('invalid', 'custody-invalid');
    if (!sameTarget(parsed.target, target)) return fail('mismatch', 'custody-target-mismatch');
    if (parsed.issuer !== expectedIssuer) return fail('mismatch', 'custody-issuer-mismatch');
    if (parsed.kid !== expectedKid) return fail('mismatch', 'custody-kid-mismatch');

    const derived = deriveEd25519Spki(parsed.privateKey);
    if (!derived) return fail('invalid', 'custody-key-invalid');
    if (expectedFingerprint !== null && derived.fingerprint !== expectedFingerprint) return fail('mismatch', 'custody-fingerprint-mismatch');
    if (expectedPublicKey !== null && derived.publicKey !== expectedPublicKey) return fail('mismatch', 'custody-public-key-mismatch');

    return Object.freeze({filePath, fingerprint: derived.fingerprint, issuer: parsed.issuer, kid: parsed.kid, publicKey: derived.publicKey, state: 'valid', target});
}

/**
 * @summary Stages the owner-only private signing custody file atomically (`0o700` dir, `0o600` file,
 * non-symlink, create-only via `linkSync`) and immediately pair-checks the written bytes from disk.
 * @param {Object} options
 * @returns {Readonly<Object>}
 */
export function writePrivateCustodyFile({filePath, target, issuer, kid, privateKeyDerBase64Url, uid = process.getuid?.()} = {}) {
    const normalized = validCustodyBinding(filePath, target, issuer, kid, uid);
    if (!normalized) throw codedError('writePrivateCustodyFile: invalid custody arguments.', 'custody-binding-invalid');

    const derived = deriveEd25519Spki(privateKeyDerBase64Url);
    if (!derived) throw codedError('writePrivateCustodyFile: invalid Ed25519 PKCS8 key.', 'custody-key-invalid');

    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    if (!isSafeNode(fs.lstatSync(dir), uid, true)) throw codedError('writePrivateCustodyFile: custody directory mode or ownership is unsafe.', 'custody-mode-unsafe');

    try {
        const existing = fs.lstatSync(filePath);
        throw codedError(
            existing.isSymbolicLink() ? 'writePrivateCustodyFile: refusing symlink custody path.' : 'writePrivateCustodyFile: refusing to overwrite existing custody file.',
            existing.isSymbolicLink() ? 'custody-mode-unsafe' : 'custody-already-exists'
        );
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }

    const
        payload  = stringifyCanonicalJson({issuer, kid, privateKey: privateKeyDerBase64Url, target: {dataRoot: normalized.dataRoot, planeId: normalized.planeId}, version: CUSTODY_VERSION}),
        noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0,
        tmpPath  = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);

    let tmpFd = null;
    try {
        tmpFd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
        fs.writeFileSync(tmpFd, payload + '\n', 'utf8');
        fs.fsyncSync(tmpFd);
        fs.closeSync(tmpFd);
        tmpFd = null;
        fs.linkSync(tmpPath, filePath);
    } catch (error) {
        if (tmpFd !== null) try { fs.closeSync(tmpFd); } catch {}
        if (error?.code === 'EEXIST') throw codedError('writePrivateCustodyFile: custody file already exists.', 'custody-already-exists');
        throw error;
    } finally { try { fs.unlinkSync(tmpPath); } catch {} }

    try {
        const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {}

    const verified = inspectPrivateCustodyFile({expectedFingerprint: derived.fingerprint, expectedIssuer: issuer, expectedKid: kid, expectedPublicKey: derived.publicKey, expectedTarget: normalized, filePath, uid});
    if (verified.state !== 'valid') throw codedError(`writePrivateCustodyFile: post-write verification failed (${verified.code}).`, verified.code);
    return verified;
}

/**
 * @summary Validates a fresh Memory Core `get_identity_publication_lineage` witness against the target.
 * @param {*} lineage
 * @param {Object} expectedTarget `{planeId, dataRoot}`.
 * @returns {Readonly<Object>}
 */
export function classifyPlaneLineage(lineage, expectedTarget) {
    const out = (kind, code, extra = {}) => Object.freeze({...(code !== undefined ? {code} : {}), kind, ...extra});
    if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage)) return out('unavailable', 'lineage-observation-invalid');
    if (lineage.target !== undefined && !sameTarget(lineage.target, expectedTarget)) return out('refused', 'target-mismatch');

    if (lineage.state === 'fenced') return out('fenced', safeCode(lineage.code, 'publication-restore-fenced'));
    if (lineage.state === 'conflict') return out('refused', safeCode(lineage.code, 'lineage-conflict'));
    if (lineage.state === 'unavailable' || lineage.state === 'unadmitted') {
        const code = safeCode(lineage.code, 'lineage-unavailable');
        return out(code === 'publication-not-provisioned' ? 'unprovisioned' : 'unavailable', code);
    }
    if (lineage.state !== 'reserved' && lineage.state !== 'bound') return out('unavailable', 'lineage-observation-invalid');

    const expectedFingerprint = lineage.state === 'reserved' ? null : lineage.fingerprint;
    if (!sameTarget(lineage.target, expectedTarget) || !isIdentityPublicationIdentifier(lineage.issuer) ||
        !hasExactKeys(lineage.reservation, RESERVATION_KEYS) || !validAttemptId(lineage.reservation.attemptId) ||
        !isIdentityPublicationIdentifier(lineage.reservation.kid) || !isSetupRunId(lineage.reservation.originRunId) ||
        (lineage.state === 'reserved' ? lineage.fingerprint !== null : (typeof lineage.fingerprint !== 'string' || !FINGERPRINT_RE.test(lineage.fingerprint)))) {
        return out('refused', 'lineage-observation-invalid');
    }

    const head = familyLineageHead({fingerprint: expectedFingerprint, issuer: lineage.issuer, planeId: expectedTarget.planeId, reservation: lineage.reservation});
    if (lineage.head !== head) return out('refused', 'lineage-head-invalid');

    return Object.freeze({
        kind   : lineage.state,
        lineage: Object.freeze({
            fingerprint: expectedFingerprint, head: lineage.head, issuer: lineage.issuer,
            reservation: Object.freeze({...lineage.reservation}),
            target     : Object.freeze({dataRoot: expectedTarget.dataRoot, planeId: expectedTarget.planeId})
        })
    });
}

/**
 * @summary Calls `readLineage` and classifies the response against `expectedTarget`, failing closed as `unavailable` if reading throws.
 * @param {Function} readLineage
 * @param {Object} expectedTarget `{planeId, dataRoot}`.
 * @returns {Promise<Readonly<Object>>}
 */
export async function observePlaneLineage(readLineage, expectedTarget) {
    try { return classifyPlaneLineage(await readLineage(), expectedTarget); }
    catch { return Object.freeze({code: 'lineage-observation-unavailable', kind: 'unavailable'}); }
}

/**
 * @summary The founding input as the env carrier holds it and Memory Core installs it: the canonical JSON
 * of a valid `{seed, sourceRevision}`.
 * @param {String|Object} value Carrier text, or a decoded founding input such as a reviewed file's content.
 * @returns {String|null} The canonical text, or `null` when the value is no valid founding input.
 */
export function foundingCarrierText(value) {
    try {
        const input = typeof value === 'string' ? decodeIdentityPublicationBootJson(value) : value;
        return isFoundingInput(input) ? stringifyCanonicalJson(input) : null;
    } catch {
        return null;
    }
}

/**
 * @summary The founding input of a plane that has nothing to found: the empty compiled seed. Setup supplies it
 * only to a plane it proves fresh, or when the operator names it; on a plane with history it is a one-way choice.
 */
export const EMPTY_FOUNDING_TEXT = foundingCarrierText({seed: compileFoundingFamilySeed({identities: [], subjects: []}), sourceRevision: 'empty-founding-seed'});

/**
 * @summary The snapshot answers by which a plane proves it holds no founding row: publication unprovisioned,
 * or a bound plane that installed none.
 */
export const UNFOUNDED_SNAPSHOT_CODES = Object.freeze(['publication-not-provisioned', 'publication-history-unavailable']);

/**
 * @summary Whether Memory Core installed the expected founding input, read from its publication snapshot.
 * Until the Fleet publisher admits a baseline the snapshot answers `membership-unknown` and shows only the
 * founding digest; the source revision becomes readable with `foundingProvenance`. An installed founding is
 * therefore not restored reviews: those wait for the baseline, which `baseline` reports.
 * @param {Object|null} snapshot The `get_identity_publication_snapshot` answer, `null` when unreadable.
 * @param {String|null} foundingText The expected canonical founding input.
 * @returns {Readonly<{kind: 'installed'|'refused'|'unavailable', code: String|null, baseline: Boolean}>}
 */
export function classifyFoundingObservation(snapshot, foundingText) {
    if (!foundingText) return Object.freeze({baseline: false, code: 'founding-input-required', kind: 'refused'});
    const {seed, sourceRevision} = JSON.parse(foundingText);
    if (snapshot?.state !== 'available' && snapshot?.code !== 'membership-unknown') {
        const code = typeof snapshot?.code === 'string' && snapshot.code ? snapshot.code : 'publication-snapshot-unavailable';
        return Object.freeze({baseline: false, code, kind: code.startsWith('founding-') ? 'refused' : 'unavailable'});
    }
    const provenance = snapshot.snapshot?.foundingProvenance;
    if (snapshot.publicationObservation?.founding?.digest !== seed.digest) return Object.freeze({baseline: false, code: 'founding-digest-mismatch', kind: 'refused'});
    if (provenance && provenance.sourceRevision !== sourceRevision) return Object.freeze({baseline: false, code: 'founding-provenance-mismatch', kind: 'refused'});
    return Object.freeze({baseline: snapshot.state === 'available', code: null, kind: 'installed'});
}

/**
 * @summary Distinguishes positively proved first provisioning (`absent`) from pair-checked existing trust
 * (`bound`/`reserved`) and unproved existing custody or malformed carrier configuration (`refused`).
 * A valid founding payload travels with the trust it was written beside; one without BOOT is refused.
 * @param {Object} options
 * @returns {{state: 'absent'|'reserved'|'bound'|'refused', env: Object|null, code: String|null, reason: String|null}}
 */
export function inspectPreservedPublicationEnv({envFile, target, secretsDir, record} = {}) {
    let carrierFounding = null;
    const refuse       = (code, reason) => ({code, env: null, reason, state: 'refused'});
    const withFounding = env => carrierFounding ? {...env, NEO_IDENTITY_PUBLICATION_FOUNDING: carrierFounding} : env;
    const boundEnv     = (bootJson, signerHostFile, signerFile = PUBLICATION_SIGNER_CONTAINER_PATH) => ({
        code  : null,
        env   : withFounding({NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE: signerFile, NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE: signerHostFile, NEO_IDENTITY_PUBLICATION_BOOT: bootJson}),
        reason: null,
        state : 'bound'
    });
    const normalized = planeTarget(target);

    let text = null;
    if (typeof envFile === 'string' && envFile.length > 0) {
        try { text = fs.readFileSync(envFile, 'utf8'); }
        catch (error) {
            if (error?.code !== 'ENOENT') return refuse('carrier-unreadable', `cannot read existing env carrier to verify publication custody: ${error?.message ?? String(error)}`);
        }
    }

    if (text) {
        const
            readVar        = name => text.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim() ?? '',
            bootJson       = readVar('NEO_IDENTITY_PUBLICATION_BOOT'),
            signerHostFile = readVar('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE'),
            signerFile     = readVar('NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE'),
            foundingText   = readVar('NEO_IDENTITY_PUBLICATION_FOUNDING'),
            hasBoot        = Boolean(bootJson && bootJson !== 'null'),
            hasSignerHost  = Boolean(signerHostFile && signerHostFile !== '/dev/null'),
            hasSignerFile  = Boolean(signerFile),
            hasFounding    = Boolean(foundingText && foundingText !== 'null');

        if (hasBoot || hasSignerHost || hasSignerFile || hasFounding) {
            if (!normalized) return refuse('target-invalid', 'existing publication trust in env carrier cannot be verified without bound target coordinates');
            if (!hasBoot) return refuse('carrier-publication-malformed', 'env carrier binds a publication signer path or founding payload without a valid NEO_IDENTITY_PUBLICATION_BOOT descriptor');
            if (hasFounding && foundingCarrierText(foundingText) !== foundingText) return refuse('carrier-publication-malformed', 'env carrier holds a malformed NEO_IDENTITY_PUBLICATION_FOUNDING payload');
            carrierFounding = hasFounding ? foundingText : null;

            let compiled;
            try { compiled = compileIdentityPublicationBoot(bootJson, normalized); }
            catch (error) { return refuse('carrier-publication-malformed', `env carrier holds malformed NEO_IDENTITY_PUBLICATION_BOOT: ${error?.message ?? String(error)}`); }
            if (!compiled?.descriptor) return refuse('carrier-publication-malformed', 'env carrier NEO_IDENTITY_PUBLICATION_BOOT did not compile to a valid descriptor');

            if (!compiled.descriptor.trust?.length) {
                if (hasSignerHost || hasSignerFile) return refuse('carrier-publication-malformed', 'reservation boot carrier unexpectedly binds private signer mount entries');
                if (!record?.class9?.current?.generate) return {code: null, env: withFounding({NEO_IDENTITY_PUBLICATION_BOOT: bootJson}), reason: null, state: 'reserved'};
            } else {
                if (!hasSignerHost || !hasSignerFile) return refuse('custody-binding-missing', 'env carrier carries bound publication trust without signer mount paths');
                const custody = inspectPrivateCustodyFile({
                    expectedFingerprint: compiled.descriptor.trust[0].fingerprint, expectedIssuer: compiled.descriptor.issuer,
                    expectedKid        : compiled.descriptor.trust[0].kid, expectedTarget: normalized, filePath: signerHostFile
                });
                return custody.state === 'valid'
                    ? boundEnv(bootJson, custody.filePath, signerFile)
                    : refuse(custody.code, `existing bound publication trust in env carrier cannot be proved against private custody (${custody.code})`);
            }
        }
    }

    const attempt = record?.class9?.current;
    if (attempt?.generate) {
        if (!normalized || !secretsDir || !sameTarget(attempt.target, normalized)) return refuse('target-mismatch', 'recorded class-9 generation does not match target coordinates');
        const custody = inspectPrivateCustodyFile({
            expectedFingerprint: attempt.generate.fingerprint, expectedIssuer: attempt.issuer, expectedKid: attempt.kid,
            expectedPublicKey  : attempt.generate.publicKey, expectedTarget: normalized,
            filePath           : attempt.generate.custodyPath ?? path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME)
        });
        if (custody.state !== 'valid') return refuse(custody.code, `recorded class-9 generation custody cannot be proved (${custody.code})`);
        return boundEnv(buildBootDescriptor({attemptId: attempt.attemptId, issuer: attempt.issuer, kid: attempt.kid, originRunId: attempt.originRunId, publicKey: custody.publicKey, target: normalized}), custody.filePath);
    }

    if (typeof secretsDir === 'string' && secretsDir.length > 0) {
        try {
            if (fs.lstatSync(path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME))) {
                return refuse('carrier-missing-with-existing-custody', 'private publication custody exists on disk while env carrier and run record carry no bound publication trust');
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') return refuse('custody-unreadable', `cannot inspect existing private publication custody file: ${error?.message ?? String(error)}`);
        }
    }

    return {code: null, env: null, reason: null, state: 'absent'};
}

/**
 * @summary Resolves the authoritative original host setup record named by a consumed plane reservation's
 * `originRunId` under `setupRoot`.
 * @param {Object} options
 * @returns {Promise<Readonly<Object>>}
 */
export async function resolveOriginalProvisioningRun({setupRoot, currentRecord, currentRecordPath, planeLineage, target, fsModule} = {}) {
    const
        normalizedTarget = planeTarget(target),
        originRunId      = planeLineage?.reservation?.originRunId ?? null,
        refuse           = code => Object.freeze({code, originRunId, state: 'refused'});

    if (typeof setupRoot !== 'string' || !path.isAbsolute(setupRoot) || !normalizedTarget || !isSetupRunId(originRunId)) {
        return refuse('origin-run-invalid');
    }

    const
        originRecordPath = setupRecordPath(setupRoot, originRunId),
        isCurrentRun     = currentRecord?.runId === originRunId && path.resolve(currentRecordPath) === path.resolve(originRecordPath);

    let originRecord = currentRecord;
    if (!isCurrentRun) {
        const loaded = await readSetupRecord(originRecordPath, {fsModule});
        if (loaded.problem) return refuse('origin-record-unreadable');
        if (!loaded.record) return refuse('origin-record-missing');
        originRecord = loaded.record;
    }

    if (!sameTarget(planeTarget(originRecord.target), normalizedTarget)) return refuse('origin-record-target-mismatch');

    const section = readClass9Section(originRecord);
    for (const [disposition, candidate] of [['current', section.current], ...section.retired.map(entry => ['retired', entry])]) {
        if (attemptMatchesLineage(candidate, planeLineage, normalizedTarget)) {
            return Object.freeze({attempt: candidate, disposition, isCurrentRun, originRecord, originRecordPath, originRunId, state: 'resolved'});
        }
    }
    return refuse('origin-attempt-missing');
}

/**
 * @summary Serializes class-9 create-once provisioning decisions across distinct run IDs and processes
 * targeting the same `(setupRoot, planeId, dataRoot)` using Brain's canonical `fileLease.mjs` primitive.
 * @private
 */
async function withProvisioningLock({setupRoot, target, timeoutMs = 15000, staleMs = 60000}, fn) {
    fs.mkdirSync(setupRoot, {recursive: true, mode: 0o700});
    const
        key      = crypto.createHash('sha256').update(`${target.planeId}\0${target.dataRoot}`, 'utf8').digest('hex').slice(0, 16),
        filename = `.class9-provisioning-${key}.lock`,
        deadline = Date.now() + timeoutMs;

    let lease = null;
    while (!lease) {
        try {
            lease = acquireFileLease({
                dir        : setupRoot, filename, owner: 'class9-provisioning', onCorrupt: 'refuse',
                isHeldFresh: ({holder, now}) => {
                    if ((now - Date.parse(holder.lastPulse || holder.startedAt)) <= staleMs) return true;
                    if (!Number.isInteger(holder.pid) || holder.pid <= 0) return false;
                    try { process.kill(holder.pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
                }
            });
        } catch (error) {
            if (!(error instanceof FileLeaseHeldError)) throw error;
            if (Date.now() >= deadline) throw codedError('provisionFamilyPublicationTrust: timed out waiting for create-once lock.', 'provisioning-lock-timeout');
            await new Promise(resolve => setTimeout(resolve, 15));
        }
    }

    try { return await fn(); } finally { lease.release(); }
}

/**
 * @summary Executes resumable verifier-first two-phase provisioning for Fleet's dedicated class-9
 * identity publication trust inside a single ordinary install or update.
 * @param {Object} options
 * @returns {Promise<Readonly<Object>>}
 */
export async function provisionFamilyPublicationTrust({
    setupRoot, record, recordPath, target, secretsDir, host, readLineage, applyVerifierBoot,
    journalDirectory = null, initializeJournalCustody = null, verifyJournalCustody = null,
    needsBootSync = null, issuer = DEFAULT_PUBLICATION_ISSUER, generateKeyPair = defaultGenerateKeyPair,
    mintAttemptId = () => crypto.randomUUID(), mintKid = () => `gen-${crypto.randomUUID()}`, uid = process.getuid?.()
} = {}) {
    const normalizedTarget = planeTarget(target);
    if (typeof setupRoot !== 'string' || !path.isAbsolute(setupRoot) || typeof secretsDir !== 'string' || !path.isAbsolute(secretsDir) ||
        typeof recordPath !== 'string' || !path.isAbsolute(recordPath) ||
        (journalDirectory !== null && (typeof journalDirectory !== 'string' || !path.isAbsolute(journalDirectory))) ||
        (initializeJournalCustody !== null && typeof initializeJournalCustody !== 'function') ||
        (verifyJournalCustody !== null && typeof verifyJournalCustody !== 'function') ||
        !normalizedTarget || !record || !isSetupRunId(record.runId) ||
        !isIdentityPublicationIdentifier(issuer) || typeof readLineage !== 'function' || typeof applyVerifierBoot !== 'function' ||
        !host?.fsModule || typeof host.now !== 'function') {
        return Object.freeze({code: 'provisioning-input-invalid', state: 'refused'});
    }

    if (describeBinding(record, {recipeVersion: record.recipeVersion, target: normalizedTarget}) !== 'bound' ||
        !sameTarget(planeTarget(record.target), normalizedTarget)) {
        return Object.freeze({code: 'target-mismatch', state: 'refused'});
    }

    const stamp = () => new Date(host.now()).toISOString(), custodyPath = path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME);

    try {
        return await withProvisioningLock({setupRoot, target: normalizedTarget}, async () => {
            let   activeRecord = record;
            const freshSelf    = await readSetupRecord(recordPath, {fsModule: host.fsModule});
            if (freshSelf.record && !freshSelf.problem && freshSelf.record.runId === record.runId &&
                (freshSelf.record.class9?.current || !record.class9?.current)) {
                activeRecord = freshSelf.record;
            }

            let originRecord, originRecordPath, isCurrentRun, section, attempt;

            const stop = (code, state = 'refused', att = attempt, recordUnproved = false) => Object.freeze({
                ...(att ? {attemptId: att.attemptId, originRunId: att.originRunId} : {}),
                ...(recordUnproved ? {recordUnproved: true} : {}),
                code,
                record: activeRecord,
                state
            });
            const boundResult = (bootJson, custody, head, reconciled) => Object.freeze({
                attemptId: attempt.attemptId, bootJson, custodyPath: custody.filePath, fingerprint: custody.fingerprint,
                head, issuer: attempt.issuer, kid: attempt.kid, originRunId: attempt.originRunId, reconciled, record: activeRecord, state: 'bound'
            });
            const saveAttempt = async () => {
                section.current = attempt;
                const updated = withClass9(isCurrentRun ? activeRecord : originRecord, section);
                await persistSetupRecord(originRecordPath, updated, host);
                originRecord = updated;
                if (isCurrentRun) activeRecord = updated;
            };
            const checkCustody = (expectedFingerprint, expectedPublicKey, filePath) => inspectPrivateCustodyFile({
                expectedFingerprint, expectedIssuer: attempt.issuer, expectedKid: attempt.kid,
                expectedPublicKey, expectedTarget: normalizedTarget, filePath, uid
            });
            const stageGenerate = (custody, filePath) => ({
                ...attempt.generate, custodyPath: filePath, failureCode: null, fingerprint: custody.fingerprint,
                outcome: 'staged', publicKey: custody.publicKey, stagedAt: attempt.generate?.stagedAt ?? stamp()
            });
            const makeConsume = fields => ({
                consumedAt          : null, dispatchedAt: attempt.consume?.dispatchedAt ?? stamp(),
                expectedPreviousHead: attempt.consume?.expectedPreviousHead ?? attempt.reserve.witnessedHead ?? attempt.reserve.intendedNextHead,
                failureCode         : null, intendedNextHead: null, outcome: 'dispatched', witnessedFingerprint: null, witnessedHead: null, ...fields
            });
            const applyPhase = async ({phase, bootJson, custody = null, expectedHead, mismatchCode, failStage = null, failFallback}) => {
                const isBind = phase === 'bind';
                try {
                    const res = await applyVerifierBoot({
                        bootJson, phase, record: activeRecord,
                        signerContainerFile: isBind ? PUBLICATION_SIGNER_CONTAINER_PATH : '',
                        signerHostFile     : isBind ? custody.filePath : null
                    });
                    if (res?.record && res.record.runId === activeRecord.runId) activeRecord = res.record;
                } catch (error) {
                    const code     = safeCode(error?.code, failFallback);
                    const diskSelf = await readSetupRecord(recordPath, {fsModule: host.fsModule}).catch(() => ({record: null, problem: 'unreadable'}));
                    let   canSave  = true;

                    if (diskSelf.record && !diskSelf.problem && diskSelf.record.runId === activeRecord.runId &&
                        sameTarget(planeTarget(diskSelf.record.target), normalizedTarget)) {
                        activeRecord = diskSelf.record;
                        if (isCurrentRun) originRecord = diskSelf.record;
                    } else if (error?.record && error.record.runId === activeRecord.runId &&
                        sameTarget(planeTarget(error.record.target), normalizedTarget)) {
                        activeRecord = error.record;
                        if (isCurrentRun) originRecord = error.record;
                    } else if (isCurrentRun) {
                        canSave = false;
                    }

                    if (failStage && canSave) {
                        attempt[failStage] = {...attempt[failStage], failureCode: code, outcome: 'failed'};
                        try {
                            await saveAttempt();
                        } catch {
                            canSave = false;
                        }
                    }
                    return {ok: false, result: stop(code, 'refused', attempt, !canSave)};
                }
                const w = await observePlaneLineage(readLineage, normalizedTarget);
                if (w.kind === 'fenced') return {ok: false, result: stop(w.code, 'fenced')};
                const expectedKind = isBind ? 'bound' : 'reserved';
                const matches      = w.kind === expectedKind && w.lineage.issuer === attempt.issuer &&
                    reservationsEqual(w.lineage.reservation, {attemptId: attempt.attemptId, kid: attempt.kid, originRunId: attempt.originRunId}) &&
                    w.lineage.fingerprint === (isBind ? custody.fingerprint : null) && w.lineage.head === expectedHead;
                if (!matches) {
                    return {ok: false, result: stop(w.kind === 'unavailable' ? w.code : mismatchCode, w.kind === 'unavailable' ? 'unavailable' : 'refused')};
                }
                return {ok: true, witness: w};
            };

            const initial = await observePlaneLineage(readLineage, normalizedTarget);
            if (initial.kind === 'fenced' || initial.kind === 'refused' || initial.kind === 'unavailable') return stop(initial.code, initial.kind, null);

            if (initial.kind === 'bound' || initial.kind === 'reserved') {
                const resolved = await resolveOriginalProvisioningRun({currentRecord: activeRecord, currentRecordPath: recordPath, fsModule: host.fsModule, planeLineage: initial.lineage, setupRoot, target: normalizedTarget});
                if (resolved.state !== 'resolved') return Object.freeze({code: resolved.code, originRunId: resolved.originRunId, record: activeRecord, state: 'refused'});
                if (resolved.disposition === 'retired') return stop('generation-retired', 'refused', resolved.attempt);

                ({originRecord, originRecordPath, isCurrentRun} = resolved);
                section = readClass9Section(originRecord);
                attempt = structuredClone(resolved.attempt);

                if (initial.kind === 'bound') {
                    if (!attempt.generate) return stop('generation-record-missing');
                    const custody = checkCustody(initial.lineage.fingerprint, attempt.generate.publicKey, attempt.generate.custodyPath);
                    if (custody.state !== 'valid') return stop(custody.code);

                    let reconciled = false;
                    if (attempt.generate.outcome !== 'staged' || attempt.generate.fingerprint !== custody.fingerprint) {
                        attempt.generate = stageGenerate(custody, attempt.generate.custodyPath);
                        reconciled       = true;
                    }
                    if (attempt.consume?.outcome !== 'consumed' || attempt.consume.witnessedHead !== initial.lineage.head) {
                        attempt.consume = makeConsume({consumedAt: stamp(), intendedNextHead: initial.lineage.head, outcome: 'consumed', witnessedFingerprint: initial.lineage.fingerprint, witnessedHead: initial.lineage.head});
                        reconciled      = true;
                    }
                    if (reconciled) await saveAttempt();

                    const verifyJournal = verifyJournalCustody ?? (journalDirectory
                        ? ({issuer: i, target: t, uid: u}) => verifyFamilyPublicationJournalCustody({directory: journalDirectory, issuer: i, target: t, uid: u})
                        : null);
                    if (verifyJournal) {
                        try {
                            await verifyJournal({issuer: attempt.issuer, target: normalizedTarget, uid});
                        } catch (error) {
                            return stop(safeCode(error?.code, 'journal-custody-unproved'));
                        }
                    }

                    const boundBootJson = buildBootDescriptor({attemptId: attempt.attemptId, issuer: attempt.issuer, kid: attempt.kid, originRunId: attempt.originRunId, publicKey: custody.publicKey, target: normalizedTarget});
                    if (typeof needsBootSync === 'function' && await needsBootSync(boundBootJson)) {
                        const sync = await applyPhase({phase: 'bind', bootJson: boundBootJson, custody, expectedHead: initial.lineage.head, mismatchCode: 'bound-sync-witness-mismatch', failFallback: 'publication-sync-failed'});
                        if (!sync.ok) return sync.result;
                    }
                    if (section.failure) {
                        delete section.failure;
                        await saveAttempt();
                    }
                    return boundResult(boundBootJson, custody, initial.lineage.head, reconciled);
                }

                if (attempt.reserve.intendedNextHead !== initial.lineage.head) return stop('reservation-head-mismatch');
                if (attempt.reserve.outcome !== 'witnessed' || attempt.reserve.witnessedHead !== initial.lineage.head) {
                    attempt.reserve = {...attempt.reserve, failureCode: null, outcome: 'witnessed', witnessedAt: stamp(), witnessedHead: initial.lineage.head};
                    await saveAttempt();
                }
            } else {
                originRecord     = activeRecord;
                originRecordPath = recordPath;
                isCurrentRun     = true;
                section          = readClass9Section(originRecord);

                if (section.current) {
                    if (!sameTarget(section.current.target, normalizedTarget)) return stop('target-mismatch', 'refused', null);
                    if (section.current.generate !== null) return stop('generation-lineage-missing', 'refused', section.current);
                    attempt         = structuredClone(section.current);
                    attempt.reserve = {...attempt.reserve, dispatchedAt: attempt.reserve.dispatchedAt ?? stamp(), failureCode: null, outcome: 'dispatched'};
                } else {
                    const attemptId = mintAttemptId(), kid = mintKid(), originRunId = originRecord.runId;
                    if (!validAttemptId(attemptId) || !isIdentityPublicationIdentifier(kid)) return stop('provisioning-input-invalid', 'refused', null);
                    attempt = {
                        attemptId, consume: null, generate: null, issuer, kid, originRunId,
                        reserve: {dispatchedAt: stamp(), expectedPreviousHead: null, failureCode: null, intendedNextHead: expectedLineageHead({attemptId, issuer, kid, originRunId, target: normalizedTarget}), outcome: 'dispatched', witnessedAt: null, witnessedHead: null},
                        target : {dataRoot: normalizedTarget.dataRoot, planeId: normalizedTarget.planeId}
                    };
                }

                await saveAttempt();
                const reserveBootJson = buildBootDescriptor({attemptId: attempt.attemptId, issuer: attempt.issuer, kid: attempt.kid, originRunId: attempt.originRunId, target: normalizedTarget});
                const resObs          = await applyPhase({
                    phase       : 'reserve', bootJson: reserveBootJson, expectedHead: attempt.reserve.intendedNextHead,
                    mismatchCode: 'reservation-witness-mismatch', failStage: 'reserve', failFallback: 'reserve-apply-failed'
                });
                if (!resObs.ok) return resObs.result;

                attempt.reserve = {...attempt.reserve, failureCode: null, outcome: 'witnessed', witnessedAt: stamp(), witnessedHead: resObs.witness.lineage.head};
                await saveAttempt();
            }

            let custody;
            if (attempt.generate === null) {
                if (fs.existsSync(custodyPath)) return stop('custody-unexpected-existing');
                attempt.generate = {custodyPath, dispatchedAt: stamp(), failureCode: null, fingerprint: null, outcome: 'dispatched', publicKey: null, stagedAt: null};
                await saveAttempt();
                try {
                    custody = writePrivateCustodyFile({filePath: custodyPath, issuer: attempt.issuer, kid: attempt.kid, privateKeyDerBase64Url: await generateKeyPair(), target: normalizedTarget, uid});
                } catch (error) {
                    attempt.generate = {...attempt.generate, failureCode: safeCode(error?.code, 'generation-failed'), outcome: 'failed'};
                    await saveAttempt();
                    return stop(attempt.generate.failureCode);
                }
                attempt.generate = stageGenerate(custody, custodyPath);
                await saveAttempt();
            } else {
                const filePath = attempt.generate.custodyPath ?? custodyPath;
                custody = checkCustody(attempt.generate.fingerprint, attempt.generate.publicKey, filePath);
                if (custody.state !== 'valid') return stop(custody.code);
                if (attempt.generate.outcome !== 'staged' || attempt.generate.fingerprint !== custody.fingerprint) {
                    attempt.generate = stageGenerate(custody, filePath);
                    await saveAttempt();
                }
            }

            const initJournal = initializeJournalCustody ?? (journalDirectory
                ? ({issuer: i, target: t, uid: u}) => initializeFamilyPublicationJournal({directory: journalDirectory, issuer: i, target: t, uid: u})
                : null);
            if (initJournal) {
                try {
                    await initJournal({issuer: attempt.issuer, target: normalizedTarget, uid});
                } catch (error) {
                    return stop(safeCode(error?.code, 'journal-initialization-failed'));
                }
            }

            const
                boundBootJson     = buildBootDescriptor({attemptId: attempt.attemptId, issuer: attempt.issuer, kid: attempt.kid, originRunId: attempt.originRunId, publicKey: custody.publicKey, target: normalizedTarget}),
                intendedBoundHead = expectedLineageHead({attemptId: attempt.attemptId, fingerprint: custody.fingerprint, issuer: attempt.issuer, kid: attempt.kid, originRunId: attempt.originRunId, target: normalizedTarget});

            attempt.consume = makeConsume({intendedNextHead: intendedBoundHead});
            await saveAttempt();

            const bindObs = await applyPhase({
                phase       : 'bind', bootJson: boundBootJson, custody, expectedHead: intendedBoundHead,
                mismatchCode: 'consume-agreement-mismatch', failStage: 'consume', failFallback: 'consume-apply-failed'
            });
            if (!bindObs.ok) return bindObs.result;

            const finalCustody = checkCustody(bindObs.witness.lineage.fingerprint, custody.publicKey, custody.filePath);
            if (finalCustody.state !== 'valid') return stop(finalCustody.code);

            attempt.consume = {...attempt.consume, consumedAt: stamp(), failureCode: null, outcome: 'consumed', witnessedFingerprint: bindObs.witness.lineage.fingerprint, witnessedHead: bindObs.witness.lineage.head};
            delete section.failure;
            await saveAttempt();
            return boundResult(boundBootJson, finalCustody, bindObs.witness.lineage.head, false);
        });
    } catch (error) {
        return Object.freeze({code: safeCode(error?.code, 'provisioning-lock-failed'), record, state: 'refused'});
    }
}
