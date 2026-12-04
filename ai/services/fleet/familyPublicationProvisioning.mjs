import crypto                            from 'node:crypto';
import fs                                from 'node:fs';
import path                              from 'node:path';
import * as yaml                         from 'js-yaml';
import {stringifyCanonicalJson}          from '../shared/canonicalJson.mjs';
import {familyLineageHead}               from '../shared/identityPublicationKeys.mjs';
import {isIdentityPublicationIdentifier} from '../shared/identityPublicationOperation.mjs';
import {compileIdentityPublicationBoot}  from '../memory-core/helpers/identityPublicationBoot.mjs';
import {persistSetupRecord}              from './hostEffects.mjs';
import {normalizeExpectedPlaneTarget}    from './mcpWireParsing.mjs';
import {
    describeBinding,
    isSetupRunId,
    readSetupRecord,
    setupRecordPath,
    withClass9
}                                         from './setupRunRecord.mjs';

/**
 * @module ai/services/fleet/familyPublicationProvisioning
 * @summary Resumable two-phase verifier-first provisioning for Fleet's dedicated class-9 identity
 * publication trust. Persists separate `class9.reserve` and `class9.generate` dispatch records inside
 * the authoritative original host setup record (resolved across new run IDs via `setupRoot` +
 * `originRunId`), enforces owner-only private custody (`0o700` dir, `0o600` file, `O_NOFOLLOW`, UID)
 * and SPKI pair-checks, never mints a replacement key without positive "never generated" proof in the
 * intact original attempt record, and verifies consumed agreement at Memory Core before completion.
 */

/** @type {String} Owner-only private signer custody filename under the host secrets directory. */
export const PUBLICATION_SIGNER_SECRET_NAME = 'fleet-identity-publication-signer.json';

/** @type {String} Read-only Docker secret path mounted exclusively inside `fleet-server`. */
export const PUBLICATION_SIGNER_CONTAINER_PATH = '/run/secrets/fleet-identity-publication-signer';

/** @type {String} Default stable publication issuer identifier when caller supplies none. */
export const DEFAULT_PUBLICATION_ISSUER = 'fleet-family-publisher';

const
    CUSTODY_VERSION  = 1,
    CUSTODY_KEYS     = Object.freeze(['issuer', 'kid', 'privateKey', 'target', 'version']),
    RESERVATION_KEYS = Object.freeze(['attemptId', 'kid', 'originRunId']),
    BASE64URL_RE     = /^[A-Za-z0-9_-]+$/,
    FINGERPRINT_RE   = /^sha256:[a-f0-9]{64}$/,
    SAFE_CODE_RE     = /^[a-z0-9][a-z0-9-]{0,63}$/,
    NON_SIGNER_SVCS  = Object.freeze(['mc-server', 'kb-server', 'orchestrator', 'ingress']);

/** @summary Checks a plain object carrying only exact own enumerable keys. */
const exact = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** @summary Checks a non-empty unpadded identifier string free of ASCII control characters. */
const validAttemptId = value => typeof value === 'string' && value.length > 0 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);

/** @summary Clamps remote/internal failure codes to bounded identifiers without leaking secrets. */
const safeCode = (value, fallback) => typeof value === 'string' && SAFE_CODE_RE.test(value) ? value : fallback;

/** @summary Freezes a detached status or descriptor object recursively. */
function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** @summary Checks whether two normalized `{planeId, dataRoot}` targets agree on both identity and root. */
function targetsEqual(left, right) {
    const a = normalizeExpectedPlaneTarget(left), b = normalizeExpectedPlaneTarget(right);
    return Boolean(a && b && a.planeId === b.planeId && a.dataRoot === b.dataRoot);
}

/** @summary Extracts strict `{planeId, dataRoot}` from a wire target or a setup-record `{planeId, dataRoot, endpoint?}` target. */
function extractPlaneTarget(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    if (!Object.keys(value).every(key => key === 'planeId' || key === 'dataRoot' || key === 'endpoint')) return null;
    return normalizeExpectedPlaneTarget({planeId: value.planeId, dataRoot: value.dataRoot});
}

/** @summary Checks whether a reservation object matches exact `{attemptId, kid, originRunId}`. */
function reservationsEqual(left, right) {
    if (!exact(left, RESERVATION_KEYS) || !exact(right, RESERVATION_KEYS)) return false;
    return left.attemptId === right.attemptId && left.kid === right.kid && left.originRunId === right.originRunId;
}

/** @summary Returns a deep-cloned `{current, retired}` class-9 section for a host record. */
function readClass9Section(record) {
    const raw = record?.class9;
    return {
        current: raw?.current ? structuredClone(raw.current) : null,
        retired: Array.isArray(raw?.retired) ? structuredClone(raw.retired) : []
    };
}

/** @summary Matches a class-9 attempt against plane lineage `{issuer, reservation, target}`. */
function attemptMatchesLineage(attempt, lineage, target) {
    return Boolean(
        attempt &&
        targetsEqual(attempt.target, target) &&
        attempt.issuer === lineage.issuer &&
        attempt.attemptId === lineage.reservation.attemptId &&
        attempt.kid === lineage.reservation.kid &&
        attempt.originRunId === lineage.reservation.originRunId
    );
}

/**
 * @summary Computes the expected MC lineage head for a phase-1 reservation (`fingerprint: null`).
 * @param {Object} options
 * @param {Object} options.target `{planeId, dataRoot}`
 * @param {String} options.issuer Stable issuer identifier.
 * @param {String} options.attemptId Reservation attempt identifier.
 * @param {String} options.kid Generation key identifier.
 * @param {String} options.originRunId Original host setup run UUID.
 * @returns {String} Canonical lineage head key.
 */
export function expectedReservationHead({target, issuer, attemptId, kid, originRunId}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (!normalized) throw new TypeError('expectedReservationHead: invalid target.');
    return familyLineageHead({
        fingerprint: null,
        issuer,
        planeId    : normalized.planeId,
        reservation: {attemptId, kid, originRunId}
    });
}

/**
 * @summary Computes the expected MC lineage head for a phase-2 bound generation (`fingerprint`).
 * @param {Object} options
 * @param {Object} options.target `{planeId, dataRoot}`
 * @param {String} options.issuer Stable issuer identifier.
 * @param {String} options.attemptId Reservation attempt identifier.
 * @param {String} options.kid Generation key identifier.
 * @param {String} options.originRunId Original host setup run UUID.
 * @param {String} options.fingerprint Canonical `sha256:<hex>` SPKI DER fingerprint.
 * @returns {String} Canonical lineage head key.
 */
export function expectedBoundHead({target, issuer, attemptId, kid, originRunId, fingerprint}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (!normalized) throw new TypeError('expectedBoundHead: invalid target.');
    return familyLineageHead({
        fingerprint,
        issuer,
        planeId    : normalized.planeId,
        reservation: {attemptId, kid, originRunId}
    });
}

/**
 * @summary Builds and validates canonical phase-1 verifier reservation JSON (`trust: null`, no future
 * public-key fingerprint).
 * @param {Object} options
 * @param {Object} options.target `{planeId, dataRoot}`
 * @param {String} options.issuer Stable issuer identifier.
 * @param {String} options.attemptId Reservation attempt identifier.
 * @param {String} options.kid Generation key identifier.
 * @param {String} options.originRunId Original host setup run UUID.
 * @returns {String} Canonical JSON text ready for `NEO_IDENTITY_PUBLICATION_BOOT`.
 */
export function buildReservationBootDescriptor({target, issuer, attemptId, kid, originRunId}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (!normalized) throw new TypeError('buildReservationBootDescriptor: invalid target.');
    const canonical = stringifyCanonicalJson({
        issuer,
        reservation: {attemptId, kid, originRunId},
        target     : {dataRoot: normalized.dataRoot, planeId: normalized.planeId},
        trust      : null,
        version    : 1
    });
    compileIdentityPublicationBoot(canonical, normalized);
    return canonical;
}

/**
 * @summary Builds and validates canonical phase-2 verifier bound-trust JSON (`trust: [{kid, publicKey}]`).
 * @param {Object} options
 * @param {Object} options.target `{planeId, dataRoot}`
 * @param {String} options.issuer Stable issuer identifier.
 * @param {String} options.attemptId Reservation attempt identifier.
 * @param {String} options.kid Generation key identifier.
 * @param {String} options.originRunId Original host setup run UUID.
 * @param {String} options.publicKey Unpadded base64url Ed25519 SPKI DER public key.
 * @returns {String} Canonical JSON text ready for `NEO_IDENTITY_PUBLICATION_BOOT`.
 */
export function buildBoundTrustBootDescriptor({target, issuer, attemptId, kid, originRunId, publicKey}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (!normalized) throw new TypeError('buildBoundTrustBootDescriptor: invalid target.');
    const canonical = stringifyCanonicalJson({
        issuer,
        reservation: {attemptId, kid, originRunId},
        target     : {dataRoot: normalized.dataRoot, planeId: normalized.planeId},
        trust      : [{kid, publicKey}],
        version    : 1
    });
    compileIdentityPublicationBoot(canonical, normalized);
    return canonical;
}

/**
 * @summary Validates an Ed25519 PKCS8 DER private key (base64url) and derives its SPKI DER public key,
 * canonical `sha256:<hex>` fingerprint, and a live sign/verify pair-check proof.
 * @param {String} privateKeyDerBase64Url Unpadded base64url-encoded Ed25519 PKCS8 DER private key.
 * @returns {Readonly<{publicKey: String, fingerprint: String}>|null} Derived public metadata, or `null`.
 */
export function deriveEd25519Spki(privateKeyDerBase64Url) {
    if (typeof privateKeyDerBase64Url !== 'string' || !BASE64URL_RE.test(privateKeyDerBase64Url)) {
        return null;
    }
    try {
        const der = Buffer.from(privateKeyDerBase64Url, 'base64url');
        if (!der.length || der.toString('base64url') !== privateKeyDerBase64Url) return null;
        const privateKey = crypto.createPrivateKey({key: der, format: 'der', type: 'pkcs8'});
        if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') return null;
        if (!privateKey.export({format: 'der', type: 'pkcs8'}).equals(der)) return null;

        const publicKeyObj = crypto.createPublicKey(privateKey);
        if (publicKeyObj.type !== 'public' || publicKeyObj.asymmetricKeyType !== 'ed25519') return null;
        const spkiDer = publicKeyObj.export({format: 'der', type: 'spki'});

        // Live cryptographic pair-check proving private custody signs for the derived public SPKI.
        const probe = crypto.randomBytes(32);
        const sig   = crypto.sign(null, probe, privateKey);
        if (!crypto.verify(null, probe, publicKeyObj, sig)) return null;

        return freeze({
            fingerprint: `sha256:${crypto.createHash('sha256').update(spkiDer).digest('hex')}`,
            publicKey  : spkiDer.toString('base64url')
        });
    } catch {
        return null;
    }
}

/**
 * @summary Inspects and pair-checks the owner-only private signing custody file on disk without exposing
 * private key material. Verifies parent directory (`0o700`, non-symlink, owner UID), regular file
 * (`O_NOFOLLOW`, `0o600`, owner UID), canonical JSON schema, target/issuer/kid binding, and derived
 * Ed25519 SPKI fingerprint/public-key agreement.
 * @param {Object} options
 * @param {String} options.filePath Absolute path to the private signer custody file.
 * @param {Object} options.expectedTarget `{planeId, dataRoot}`
 * @param {String} options.expectedIssuer Expected stable issuer identifier.
 * @param {String} options.expectedKid Expected key identifier.
 * @param {String|null} [options.expectedFingerprint=null] Optional expected SPKI SHA-256 fingerprint.
 * @param {String|null} [options.expectedPublicKey=null] Optional expected base64url SPKI DER key.
 * @param {Number} [options.uid=process.getuid?.()] Expected numeric owner UID.
 * @returns {Readonly<Object>} `{state: 'valid', ...}` or `{state: 'missing'|'invalid'|'mismatch', code}`.
 */
export function inspectPrivateCustodyFile({
    filePath,
    expectedTarget,
    expectedIssuer,
    expectedKid,
    expectedFingerprint = null,
    expectedPublicKey = null,
    uid = process.getuid?.()
} = {}) {
    const target = normalizeExpectedPlaneTarget(expectedTarget);
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !target ||
        !isIdentityPublicationIdentifier(expectedIssuer) || !isIdentityPublicationIdentifier(expectedKid) ||
        !Number.isInteger(uid)) {
        return freeze({state: 'invalid', code: 'custody-binding-invalid'});
    }

    let dirStat;
    try {
        dirStat = fs.lstatSync(path.dirname(filePath));
    } catch (error) {
        return freeze({state: error?.code === 'ENOENT' ? 'missing' : 'invalid', code: error?.code === 'ENOENT' ? 'custody-missing' : 'custody-dir-unreadable'});
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077)) {
        return freeze({state: 'invalid', code: 'custody-mode-unsafe'});
    }

    let fd, raw;
    try {
        fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077)) {
            return freeze({state: 'invalid', code: 'custody-mode-unsafe'});
        }
        raw = fs.readFileSync(fd, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return freeze({state: 'missing', code: 'custody-missing'});
        if (error?.code === 'ELOOP') return freeze({state: 'invalid', code: 'custody-mode-unsafe'});
        return freeze({state: 'invalid', code: 'custody-unreadable'});
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }

    let parsed;
    try {
        const trimmed = raw.trim();
        parsed          = JSON.parse(trimmed);
        const canonical = stringifyCanonicalJson(parsed);
        if (raw !== canonical && raw !== canonical + '\n') throw new Error();
    } catch {
        return freeze({state: 'invalid', code: 'custody-invalid'});
    }

    if (!exact(parsed, CUSTODY_KEYS) || parsed.version !== CUSTODY_VERSION) {
        return freeze({state: 'invalid', code: 'custody-invalid'});
    }
    if (!targetsEqual(parsed.target, target)) {
        return freeze({state: 'mismatch', code: 'custody-target-mismatch'});
    }
    if (parsed.issuer !== expectedIssuer) {
        return freeze({state: 'mismatch', code: 'custody-issuer-mismatch'});
    }
    if (parsed.kid !== expectedKid) {
        return freeze({state: 'mismatch', code: 'custody-kid-mismatch'});
    }

    const derived = deriveEd25519Spki(parsed.privateKey);
    if (!derived) {
        return freeze({state: 'invalid', code: 'custody-key-invalid'});
    }
    if (expectedFingerprint !== null && derived.fingerprint !== expectedFingerprint) {
        return freeze({state: 'mismatch', code: 'custody-fingerprint-mismatch'});
    }
    if (expectedPublicKey !== null && derived.publicKey !== expectedPublicKey) {
        return freeze({state: 'mismatch', code: 'custody-public-key-mismatch'});
    }

    return freeze({
        filePath,
        fingerprint: derived.fingerprint,
        issuer     : parsed.issuer,
        kid        : parsed.kid,
        publicKey  : derived.publicKey,
        state      : 'valid',
        target     : {dataRoot: target.dataRoot, planeId: target.planeId}
    });
}

/**
 * @summary Stages the owner-only private signing custody file atomically (`0o700` dir, `0o600` file,
 * non-symlink) and immediately pair-checks the written bytes from disk.
 * @param {Object} options
 * @param {String} options.filePath Absolute target path under the host secrets directory.
 * @param {Object} options.target `{planeId, dataRoot}`
 * @param {String} options.issuer Stable issuer identifier.
 * @param {String} options.kid Generation key identifier.
 * @param {String} options.privateKeyDerBase64Url Unpadded base64url Ed25519 PKCS8 DER private key.
 * @param {Number} [options.uid=process.getuid?.()] Expected numeric owner UID.
 * @returns {Readonly<Object>} Verified custody summary `{state: 'valid', publicKey, fingerprint, ...}`.
 */
export function writePrivateCustodyFile({
    filePath,
    target,
    issuer,
    kid,
    privateKeyDerBase64Url,
    uid = process.getuid?.()
} = {}) {
    const normalized = normalizeExpectedPlaneTarget(target);
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !normalized ||
        !isIdentityPublicationIdentifier(issuer) || !isIdentityPublicationIdentifier(kid) ||
        !Number.isInteger(uid)) {
        throw Object.assign(new Error('writePrivateCustodyFile: invalid custody arguments.'), {code: 'custody-binding-invalid'});
    }

    const derived = deriveEd25519Spki(privateKeyDerBase64Url);
    if (!derived) {
        throw Object.assign(new Error('writePrivateCustodyFile: invalid Ed25519 PKCS8 key.'), {code: 'custody-key-invalid'});
    }

    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.uid !== uid || (dirStat.mode & 0o077)) {
        throw Object.assign(new Error('writePrivateCustodyFile: custody directory mode or ownership is unsafe.'), {code: 'custody-mode-unsafe'});
    }

    try {
        const existingStat = fs.lstatSync(filePath);
        if (existingStat.isSymbolicLink()) {
            throw Object.assign(new Error('writePrivateCustodyFile: refusing symlink custody path.'), {code: 'custody-mode-unsafe'});
        }
        throw Object.assign(new Error('writePrivateCustodyFile: refusing to overwrite existing custody file.'), {code: 'custody-already-exists'});
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }

    const payload = stringifyCanonicalJson({
        issuer,
        kid,
        privateKey: privateKeyDerBase64Url,
        target    : {dataRoot: normalized.dataRoot, planeId: normalized.planeId},
        version   : CUSTODY_VERSION
    });
    const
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
        if (tmpFd !== null) {
            try { fs.closeSync(tmpFd); } catch {}
        }
        if (error?.code === 'EEXIST') {
            throw Object.assign(new Error('writePrivateCustodyFile: custody file already exists.'), {code: 'custody-already-exists'});
        }
        throw error;
    } finally {
        try { fs.unlinkSync(tmpPath); } catch {}
    }

    try {
        const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {
        // Directory fsync is best-effort on platforms that disallow O_RDONLY directory sync.
    }

    const verified = inspectPrivateCustodyFile({
        expectedFingerprint: derived.fingerprint,
        expectedIssuer     : issuer,
        expectedKid        : kid,
        expectedPublicKey  : derived.publicKey,
        expectedTarget     : normalized,
        filePath,
        uid
    });
    if (verified.state !== 'valid') {
        throw Object.assign(new Error(`writePrivateCustodyFile: post-write verification failed (${verified.code}).`), {code: verified.code});
    }
    return verified;
}

/**
 * @summary Verifies Compose mount direction and interim-phase safety for class-9 publication custody:
 * `mc-server` receives only the public `NEO_IDENTITY_PUBLICATION_BOOT` env var (defaulting to `null`),
 * `fleet-server` alone mounts `fleet-identity-publication-signer` as a read-only Docker secret defaulting
 * to `/dev/null` during phase-1 reservation, and no other service mounts the private signer secret.
 * @param {Object} options
 * @param {String} options.composeText Raw YAML contents of the Compose overlay file.
 * @returns {Readonly<{valid: Boolean, problems: String[]}>}
 */
export function verifyComposePublicationMounts({composeText} = {}) {
    const problems = [];
    if (typeof composeText !== 'string' || !composeText.trim()) {
        return freeze({problems: ['composeText must be a non-empty YAML string'], valid: false});
    }

    let doc;
    try {
        // Handle Compose-specific `!override` and `!reset` tags cleanly without mutating the document.
        const composeTagNames = ['!override', '!reset'];
        const composeTags     = composeTagNames.flatMap(tagName => [
            yaml.defineMappingTag(tagName, {
                create : yaml.mapTag.create,
                addPair: yaml.mapTag.addPair,
                has    : yaml.mapTag.has,
                keys   : yaml.mapTag.keys,
                get    : yaml.mapTag.get
            }),
            yaml.defineSequenceTag(tagName, {
                create : yaml.seqTag.create,
                addItem: yaml.seqTag.addItem
            }),
            yaml.defineScalarTag(tagName, {
                resolve: source => source
            })
        ]);
        const schema = yaml.YAML11_SCHEMA.withTags(composeTags);
        doc = yaml.load(composeText, {schema});
    } catch (error) {
        return freeze({problems: [`compose YAML unreadable: ${error.message}`], valid: false});
    }

    const
        services     = doc?.services ?? {},
        secrets      = doc?.secrets ?? {},
        secretName   = 'fleet-identity-publication-signer',
        mcEnv        = services['mc-server']?.environment ?? {},
        fleetEnv     = services['fleet-server']?.environment ?? {},
        fleetSecrets = Array.isArray(services['fleet-server']?.secrets) ? services['fleet-server'].secrets : [],
        secretNames  = list => list.map(item => typeof item === 'string' ? item : item?.source);

    if (mcEnv.NEO_IDENTITY_PUBLICATION_BOOT !== '${NEO_IDENTITY_PUBLICATION_BOOT:-null}') {
        problems.push('mc-server must declare NEO_IDENTITY_PUBLICATION_BOOT defaulting to null');
    }
    if (Object.hasOwn(mcEnv, 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE') ||
        Object.hasOwn(mcEnv, 'NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE')) {
        problems.push('mc-server must never receive private signer env vars');
    }
    if (fleetEnv.NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE !== '${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE:-}') {
        problems.push('fleet-server must declare NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_FILE defaulting to empty for interim phase 1');
    }
    if (!secretNames(fleetSecrets).includes(secretName)) {
        problems.push(`fleet-server must mount Docker secret '${secretName}'`);
    }
    if (secrets[secretName]?.file !== '${NEO_FLEET_IDENTITY_PUBLICATION_SIGNER_HOST_FILE:-/dev/null}') {
        problems.push(`top-level secret '${secretName}' must default to /dev/null for interim phase 1`);
    }

    for (const serviceName of NON_SIGNER_SVCS) {
        const svcSecrets = Array.isArray(services[serviceName]?.secrets) ? secretNames(services[serviceName].secrets) : [];
        if (svcSecrets.includes(secretName)) {
            problems.push(`service '${serviceName}' must never mount private secret '${secretName}'`);
        }
        const svcVolumes  = Array.isArray(services[serviceName]?.volumes) ? services[serviceName].volumes : [];
        const leaksSigner = svcVolumes.some(vol => JSON.stringify(vol).includes('fleet-identity-publication-signer'));
        if (leaksSigner) {
            problems.push(`service '${serviceName}' must never bind-mount private signer custody`);
        }
    }

    return freeze({problems, valid: problems.length === 0});
}

/**
 * @summary Validates a fresh Memory Core `get_identity_publication_lineage` witness against the
 * independently held target (`planeId` and `dataRoot`).
 * @param {*} lineage Candidate lineage observation from Memory Core.
 * @param {Object} expectedTarget `{planeId, dataRoot}`.
 * @returns {Readonly<Object>} Normalized classification `{kind, code?, lineage?}`.
 */
export function classifyPlaneLineage(lineage, expectedTarget) {
    if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage)) {
        return freeze({code: 'lineage-observation-invalid', kind: 'unavailable'});
    }

    if (lineage.target !== undefined) {
        if (!targetsEqual(lineage.target, expectedTarget)) {
            return freeze({code: 'target-mismatch', kind: 'refused'});
        }
    }

    if (lineage.state === 'fenced') {
        return freeze({code: safeCode(lineage.code, 'publication-restore-fenced'), kind: 'fenced'});
    }
    if (lineage.state === 'conflict') {
        return freeze({code: safeCode(lineage.code, 'lineage-conflict'), kind: 'refused'});
    }
    if (lineage.state === 'unavailable' || lineage.state === 'unadmitted') {
        const code = safeCode(lineage.code, 'lineage-unavailable');
        if (code === 'publication-not-provisioned') {
            return freeze({code, kind: 'unprovisioned'});
        }
        return freeze({code, kind: 'unavailable'});
    }
    if (lineage.state !== 'reserved' && lineage.state !== 'bound') {
        return freeze({code: 'lineage-observation-invalid', kind: 'unavailable'});
    }

    if (!targetsEqual(lineage.target, expectedTarget) ||
        !isIdentityPublicationIdentifier(lineage.issuer) ||
        !exact(lineage.reservation, RESERVATION_KEYS) ||
        !validAttemptId(lineage.reservation.attemptId) ||
        !isIdentityPublicationIdentifier(lineage.reservation.kid) ||
        !isSetupRunId(lineage.reservation.originRunId)) {
        return freeze({code: 'lineage-observation-invalid', kind: 'refused'});
    }

    const expectedFingerprint = lineage.state === 'reserved' ? null : lineage.fingerprint;
    if (lineage.state === 'reserved' && lineage.fingerprint !== null) {
        return freeze({code: 'lineage-observation-invalid', kind: 'refused'});
    }
    if (lineage.state === 'bound' && (typeof lineage.fingerprint !== 'string' || !FINGERPRINT_RE.test(lineage.fingerprint))) {
        return freeze({code: 'lineage-observation-invalid', kind: 'refused'});
    }

    const expectedHead = familyLineageHead({
        fingerprint: expectedFingerprint,
        issuer     : lineage.issuer,
        planeId    : expectedTarget.planeId,
        reservation: lineage.reservation
    });
    if (lineage.head !== expectedHead) {
        return freeze({code: 'lineage-head-invalid', kind: 'refused'});
    }

    return freeze({
        kind   : lineage.state,
        lineage: {
            fingerprint: expectedFingerprint,
            head       : lineage.head,
            issuer     : lineage.issuer,
            reservation: {...lineage.reservation},
            target     : {dataRoot: expectedTarget.dataRoot, planeId: expectedTarget.planeId}
        }
    });
}

/**
 * @summary Resolves the authoritative original host setup record named by a consumed plane reservation's
 * `originRunId` under `setupRoot`. A later run's fresh empty record can never substitute for missing,
 * unreadable, target-mismatched, or retired original history.
 * @param {Object} options
 * @param {String} options.setupRoot Canonical host setup records directory (`~/.neo-ai/setup`).
 * @param {Object} options.currentRecord The invoking run's validated setup record.
 * @param {String} options.currentRecordPath Absolute path of `currentRecord`.
 * @param {Object} options.planeLineage Validated `reserved` or `bound` plane lineage carrying `reservation.originRunId`.
 * @param {Object} options.target Independently held `{planeId, dataRoot}`.
 * @param {Object} options.fsModule `node:fs/promises`-shaped host filesystem.
 * @returns {Promise<Readonly<Object>>} `{state: 'resolved', originRecord, originRecordPath, attempt, isCurrentRun}` or `{state: 'refused', code, originRunId}`.
 */
export async function resolveOriginalProvisioningRun({
    setupRoot,
    currentRecord,
    currentRecordPath,
    planeLineage,
    target,
    fsModule
} = {}) {
    const normalizedTarget = extractPlaneTarget(target);
    const originRunId      = planeLineage?.reservation?.originRunId ?? null;

    if (typeof setupRoot !== 'string' || !path.isAbsolute(setupRoot) || !normalizedTarget || !isSetupRunId(originRunId)) {
        return freeze({code: 'origin-run-invalid', originRunId, state: 'refused'});
    }

    const
        originRecordPath = setupRecordPath(setupRoot, originRunId),
        isCurrentRun     = currentRecord?.runId === originRunId && path.resolve(currentRecordPath) === path.resolve(originRecordPath);

    let originRecord;
    if (isCurrentRun) {
        originRecord = currentRecord;
    } else {
        const loaded = await readSetupRecord(originRecordPath, {fsModule});
        if (loaded.problem) {
            return freeze({code: 'origin-record-unreadable', originRunId, state: 'refused'});
        }
        if (!loaded.record) {
            return freeze({code: 'origin-record-missing', originRunId, state: 'refused'});
        }
        originRecord = loaded.record;
    }

    if (!targetsEqual(extractPlaneTarget(originRecord.target), normalizedTarget)) {
        return freeze({code: 'origin-record-target-mismatch', originRunId, state: 'refused'});
    }

    const section = readClass9Section(originRecord);
    if (attemptMatchesLineage(section.current, planeLineage, normalizedTarget)) {
        return freeze({
            attempt    : section.current,
            disposition: 'current',
            isCurrentRun,
            originRecord,
            originRecordPath,
            originRunId,
            state      : 'resolved'
        });
    }

    const retiredMatch = section.retired.find(entry => attemptMatchesLineage(entry, planeLineage, normalizedTarget)) ?? null;
    if (retiredMatch) {
        return freeze({
            attempt    : retiredMatch,
            disposition: 'retired',
            isCurrentRun,
            originRecord,
            originRecordPath,
            originRunId,
            state      : 'resolved'
        });
    }

    return freeze({code: 'origin-attempt-missing', originRunId, state: 'refused'});
}

/** @summary Default Ed25519 key pair generator returning unpadded base64url PKCS8 DER. */
function defaultGenerateKeyPair() {
    const {privateKey} = crypto.generateKeyPairSync('ed25519');
    return privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64url');
}

/** @summary Checks whether a numeric OS process id is currently alive on this host. */
function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

/**
 * @summary Serializes class-9 create-once provisioning decisions across distinct run IDs and processes
 * targeting the same `(setupRoot, planeId, dataRoot)` using an exclusive `O_CREAT | O_EXCL` lock file
 * with per-token atomic stale-lock reclaim (`O_CREAT | O_EXCL` reclaim gate) and inode/token-verified
 * release so a racing second process can never unlink a live replacement lock.
 * @param {Object} options
 * @param {String} options.setupRoot
 * @param {{planeId: String, dataRoot: String}} options.target
 * @param {Number} [options.timeoutMs=15000]
 * @param {Number} [options.staleMs=60000]
 * @param {Number} [options.pid=process.pid]
 * @param {Function} [options.isAlive=isPidAlive]
 * @param {Function|null} [options.onBeforeReclaim=null]
 * @param {Function|null} [options.onBeforeRelease=null]
 * @param {Function} fn
 * @returns {Promise<*>}
 */
export async function withProvisioningLock({
    setupRoot,
    target,
    timeoutMs = 15000,
    staleMs = 60000,
    pid = process.pid,
    isAlive = isPidAlive,
    onBeforeReclaim = null,
    onBeforeRelease = null
}, fn) {
    fs.mkdirSync(setupRoot, {recursive: true, mode: 0o700});
    const
        key      = crypto.createHash('sha256').update(`${target.planeId}\0${target.dataRoot}`, 'utf8').digest('hex').slice(0, 16),
        lockPath = path.join(setupRoot, `.class9-provisioning-${key}.lock`),
        noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0,
        token    = crypto.randomUUID(),
        deadline = Date.now() + timeoutMs;

    const inspectLockFile = () => {
        const stat = fs.lstatSync(lockPath);
        if (stat.isSymbolicLink() || !stat.isFile()) return null;
        const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (!meta || typeof meta !== 'object') return null;
        const metaToken = typeof meta.token === 'string' && /^[a-f0-9-]{8,64}$/i.test(meta.token) ? meta.token : null;
        return {dev: stat.dev, ino: stat.ino, meta, mtimeMs: stat.mtimeMs, token: metaToken};
    };

    let acquired = false, acquiredDev = null, acquiredIno = null;
    while (!acquired) {
        try {
            const fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
            try {
                fs.writeFileSync(fd, JSON.stringify({acquiredAt: Date.now(), pid, token}) + '\n', 'utf8');
                fs.fsyncSync(fd);
                const stat = fs.fstatSync(fd);
                acquiredDev = stat.dev;
                acquiredIno = stat.ino;
            } finally {
                fs.closeSync(fd);
            }
            acquired = true;
        } catch (error) {
            if (error?.code !== 'EEXIST') throw error;

            let reclaimed = false;
            try {
                const observed = inspectLockFile();
                if (observed && observed.token && Date.now() - observed.mtimeMs > staleMs && !isAlive(observed.meta?.pid)) {
                    if (typeof onBeforeReclaim === 'function') {
                        await onBeforeReclaim({lockPath, observed});
                    }
                    const reclaimPath = path.join(setupRoot, `.class9-reclaim-${key}-${observed.token}.lock`);
                    let reclaimFd = null;
                    try {
                        reclaimFd = fs.openSync(reclaimPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
                        fs.writeFileSync(reclaimFd, JSON.stringify({pid, reclaimedAt: Date.now(), reclaimedToken: observed.token}) + '\n', 'utf8');
                        fs.fsyncSync(reclaimFd);
                    } catch (reclaimErr) {
                        if (reclaimErr?.code !== 'EEXIST') throw reclaimErr;
                    } finally {
                        if (reclaimFd !== null) fs.closeSync(reclaimFd);
                    }

                    if (reclaimFd !== null) {
                        try {
                            const current = inspectLockFile();
                            if (current &&
                                current.dev === observed.dev &&
                                current.ino === observed.ino &&
                                current.token === observed.token &&
                                !isAlive(current.meta?.pid)) {
                                fs.unlinkSync(lockPath);
                                reclaimed = true;
                            }
                        } finally {
                            try { fs.unlinkSync(reclaimPath); } catch {}
                        }
                    }
                }
            } catch {
                // Lock disappeared or could not be inspected; retry cleanly.
            }

            if (!reclaimed) {
                if (Date.now() >= deadline) {
                    throw Object.assign(new Error('provisionFamilyPublicationTrust: timed out waiting for create-once lock.'), {
                        code: 'provisioning-lock-timeout'
                    });
                }
                await new Promise(resolve => setTimeout(resolve, 15));
            }
        }
    }

    try {
        return await fn({lockPath, token});
    } finally {
        try {
            if (typeof onBeforeRelease === 'function') {
                await onBeforeRelease({lockPath, token});
            }
            const current = inspectLockFile();
            if (current &&
                current.dev === acquiredDev &&
                current.ino === acquiredIno &&
                current.token === token &&
                current.meta?.pid === pid) {
                fs.unlinkSync(lockPath);
            }
        } catch {
            // Lock already gone or no longer owned by this acquirer.
        }
    }
}

/**
 * @summary Executes resumable verifier-first two-phase provisioning for Fleet's dedicated class-9
 * identity publication trust inside a single ordinary install or update.
 * @param {Object} options
 * @param {String} options.setupRoot Canonical host setup records directory (`~/.neo-ai/setup`).
 * @param {Object} options.record Current run's setup record (must bind `target`).
 * @param {String} options.recordPath Absolute path of `record`.
 * @param {Object} options.target Independently held `{planeId, dataRoot}`.
 * @param {String} options.secretsDir Owner-only host secrets directory.
 * @param {Object} options.host Host effect adapter (`{fsModule, now}`).
 * @param {Function} options.readLineage Async observer returning Memory Core's live `get_identity_publication_lineage` result.
 * @param {Function} options.applyVerifierBoot Async phase applier `({phase, bootJson, signerHostFile, signerContainerFile, record}) => {record?}`.
 * @param {String} [options.issuer=DEFAULT_PUBLICATION_ISSUER] Stable publication issuer identifier.
 * @param {Function} [options.generateKeyPair] Optional key-pair seam returning base64url Ed25519 PKCS8 DER.
 * @param {Function} [options.mintAttemptId] Optional attempt-ID generator (defaults to `crypto.randomUUID`).
 * @param {Function} [options.mintKid] Optional kid generator (defaults to `gen-<uuid>`).
 * @param {Number} [options.uid=process.getuid?.()] Expected numeric owner UID for custody checks.
 * @returns {Promise<Readonly<Object>>} Bound `{state: 'bound', ...}` or bounded `{state: 'refused'|'fenced'|'unavailable', code, ...}`.
 */
export async function provisionFamilyPublicationTrust({
    setupRoot,
    record,
    recordPath,
    target,
    secretsDir,
    host,
    readLineage,
    applyVerifierBoot,
    issuer = DEFAULT_PUBLICATION_ISSUER,
    generateKeyPair = defaultGenerateKeyPair,
    mintAttemptId = () => crypto.randomUUID(),
    mintKid = () => `gen-${crypto.randomUUID()}`,
    uid = process.getuid?.()
} = {}) {
    const normalizedTarget = extractPlaneTarget(target);
    if (typeof setupRoot !== 'string' || !path.isAbsolute(setupRoot) ||
        typeof secretsDir !== 'string' || !path.isAbsolute(secretsDir) ||
        typeof recordPath !== 'string' || !path.isAbsolute(recordPath) ||
        !normalizedTarget || !record || !isSetupRunId(record.runId) ||
        !isIdentityPublicationIdentifier(issuer) ||
        typeof readLineage !== 'function' || typeof applyVerifierBoot !== 'function' ||
        !host?.fsModule || typeof host.now !== 'function') {
        return freeze({code: 'provisioning-input-invalid', state: 'refused'});
    }

    if (describeBinding(record, {recipeVersion: record.recipeVersion, target: normalizedTarget}) !== 'bound' ||
        !targetsEqual(extractPlaneTarget(record.target), normalizedTarget)) {
        return freeze({code: 'target-mismatch', state: 'refused'});
    }

    const
        stamp       = () => new Date(host.now()).toISOString(),
        custodyPath = path.join(secretsDir, PUBLICATION_SIGNER_SECRET_NAME);

    try {
        return await withProvisioningLock({setupRoot, target: normalizedTarget}, async () => {
            let   activeRecord = record;
            const freshSelf    = await readSetupRecord(recordPath, {fsModule: host.fsModule});
            if (freshSelf.record && !freshSelf.problem && freshSelf.record.runId === record.runId &&
                (freshSelf.record.class9?.current || !record.class9?.current)) {
                activeRecord = freshSelf.record;
            }

    /** @summary Persists updated `class9` state onto the authoritative origin record without clobbering sibling receipt history. */
    async function saveOriginClass9(originRecord, originRecordPath, isCurrentRun, nextClass9) {
        const base    = isCurrentRun ? activeRecord : originRecord;
        const updated = withClass9(base, nextClass9);
        await persistSetupRecord(originRecordPath, updated, host);
        if (isCurrentRun) activeRecord = updated;
        return updated;
    }

    /** @summary Safely invokes `readLineage()` and classifies against `normalizedTarget`. */
    async function observeLineage() {
        try {
            return classifyPlaneLineage(await readLineage(), normalizedTarget);
        } catch {
            return freeze({code: 'lineage-observation-unavailable', kind: 'unavailable'});
        }
    }

    /** @summary Applies verifier boot config and carries forward any updated setup record (receipts/history). */
    async function applyBoot({bootJson, phase, signerHostFile, signerContainerFile}) {
        const res = await applyVerifierBoot({
            bootJson,
            phase,
            record             : activeRecord,
            signerContainerFile,
            signerHostFile
        });
        if (res?.record && res.record.runId === activeRecord.runId) {
            activeRecord = res.record;
        }
        return res;
    }

    const initial = await observeLineage();
    if (initial.kind === 'fenced') {
        return freeze({code: initial.code, record: activeRecord, state: 'fenced'});
    }
    if (initial.kind === 'refused' || initial.kind === 'unavailable') {
        return freeze({code: initial.code, record: activeRecord, state: initial.kind});
    }

    let originRecord, originRecordPath, isCurrentRun, section, attempt;

    if (initial.kind === 'bound' || initial.kind === 'reserved') {
        const resolved = await resolveOriginalProvisioningRun({
            currentRecord    : activeRecord,
            currentRecordPath: recordPath,
            fsModule         : host.fsModule,
            planeLineage     : initial.lineage,
            setupRoot,
            target           : normalizedTarget
        });
        if (resolved.state !== 'resolved') {
            return freeze({
                code       : resolved.code,
                originRunId: resolved.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }
        if (resolved.disposition === 'retired') {
            return freeze({
                attemptId  : resolved.attempt.attemptId,
                code       : 'generation-retired',
                originRunId: resolved.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }

        originRecord     = resolved.originRecord;
        originRecordPath = resolved.originRecordPath;
        isCurrentRun     = resolved.isCurrentRun;
        section          = readClass9Section(originRecord);
        attempt          = structuredClone(resolved.attempt);

        if (initial.kind === 'bound') {
            if (!attempt.generate) {
                return freeze({
                    attemptId  : attempt.attemptId,
                    code       : 'generation-record-missing',
                    originRunId: attempt.originRunId,
                    record     : activeRecord,
                    state      : 'refused'
                });
            }
            const custody = inspectPrivateCustodyFile({
                expectedFingerprint: initial.lineage.fingerprint,
                expectedIssuer     : attempt.issuer,
                expectedKid        : attempt.kid,
                expectedPublicKey  : attempt.generate.publicKey,
                expectedTarget     : normalizedTarget,
                filePath           : attempt.generate.custodyPath,
                uid
            });
            if (custody.state !== 'valid') {
                return freeze({
                    attemptId  : attempt.attemptId,
                    code       : custody.code,
                    originRunId: attempt.originRunId,
                    record     : activeRecord,
                    state      : 'refused'
                });
            }

            let reconciled = false;
            if (attempt.generate.outcome !== 'staged' || attempt.generate.fingerprint !== custody.fingerprint) {
                attempt.generate = {
                    ...attempt.generate,
                    fingerprint: custody.fingerprint,
                    outcome    : 'staged',
                    publicKey  : custody.publicKey,
                    stagedAt   : attempt.generate.stagedAt ?? stamp()
                };
                reconciled = true;
            }
            if (!attempt.consume || attempt.consume.outcome !== 'consumed' ||
                attempt.consume.witnessedHead !== initial.lineage.head) {
                attempt.consume = {
                    consumedAt          : stamp(),
                    dispatchedAt        : attempt.consume?.dispatchedAt ?? stamp(),
                    expectedPreviousHead: attempt.consume?.expectedPreviousHead ?? attempt.reserve.witnessedHead ?? attempt.reserve.intendedNextHead,
                    failureCode         : null,
                    intendedNextHead    : initial.lineage.head,
                    outcome             : 'consumed',
                    witnessedFingerprint: initial.lineage.fingerprint,
                    witnessedHead       : initial.lineage.head
                };
                reconciled = true;
            }
            if (reconciled) {
                section.current = attempt;
                originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
            }

            const boundBootJson = buildBoundTrustBootDescriptor({
                attemptId  : attempt.attemptId,
                issuer     : attempt.issuer,
                kid        : attempt.kid,
                originRunId: attempt.originRunId,
                publicKey  : custody.publicKey,
                target     : normalizedTarget
            });
            return freeze({
                attemptId  : attempt.attemptId,
                bootJson   : boundBootJson,
                custodyPath: custody.filePath,
                fingerprint: custody.fingerprint,
                head       : initial.lineage.head,
                issuer     : attempt.issuer,
                kid        : attempt.kid,
                originRunId: attempt.originRunId,
                reconciled,
                record     : activeRecord,
                state      : 'bound'
            });
        }

        // initial.kind === 'reserved': reconcile lost reserve acknowledgement if still dispatched.
        if (attempt.reserve.intendedNextHead !== initial.lineage.head) {
            return freeze({
                attemptId  : attempt.attemptId,
                code       : 'reservation-head-mismatch',
                originRunId: attempt.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }
        if (attempt.reserve.outcome !== 'witnessed' || attempt.reserve.witnessedHead !== initial.lineage.head) {
            attempt.reserve = {
                ...attempt.reserve,
                failureCode  : null,
                outcome      : 'witnessed',
                witnessedAt  : stamp(),
                witnessedHead: initial.lineage.head
            };
            section.current = attempt;
            originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
        }
    } else {
        // initial.kind === 'unprovisioned': Phase 1 verifier-first reservation.
        originRecord     = activeRecord;
        originRecordPath = recordPath;
        isCurrentRun     = true;
        section          = readClass9Section(originRecord);

        if (section.current) {
            if (!targetsEqual(section.current.target, normalizedTarget)) {
                return freeze({code: 'target-mismatch', record: activeRecord, state: 'refused'});
            }
            if (section.current.generate !== null) {
                return freeze({
                    attemptId  : section.current.attemptId,
                    code       : 'generation-lineage-missing',
                    originRunId: section.current.originRunId,
                    record     : activeRecord,
                    state      : 'refused'
                });
            }
            attempt = structuredClone(section.current);
            attempt.reserve = {
                ...attempt.reserve,
                dispatchedAt: attempt.reserve.dispatchedAt ?? stamp(),
                failureCode : null,
                outcome     : 'dispatched'
            };
        } else {
            const
                attemptId    = mintAttemptId(),
                kid          = mintKid(),
                originRunId  = originRecord.runId,
                reservedHead = expectedReservationHead({attemptId, issuer, kid, originRunId, target: normalizedTarget});

            if (!validAttemptId(attemptId) || !isIdentityPublicationIdentifier(kid)) {
                return freeze({code: 'provisioning-input-invalid', record: activeRecord, state: 'refused'});
            }

            attempt = {
                attemptId,
                consume : null,
                generate: null,
                issuer,
                kid,
                originRunId,
                reserve : {
                    dispatchedAt        : stamp(),
                    expectedPreviousHead: null,
                    failureCode         : null,
                    intendedNextHead    : reservedHead,
                    outcome             : 'dispatched',
                    witnessedAt         : null,
                    witnessedHead       : null
                },
                target     : {dataRoot: normalizedTarget.dataRoot, planeId: normalizedTarget.planeId}
            };
        }

        // Persist class9.reserve dispatch record durably BEFORE applying verifier boot configuration.
        section.current = attempt;
        originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);

        const reserveBootJson = buildReservationBootDescriptor({
            attemptId  : attempt.attemptId,
            issuer     : attempt.issuer,
            kid        : attempt.kid,
            originRunId: attempt.originRunId,
            target     : normalizedTarget
        });

        try {
            await applyBoot({
                bootJson           : reserveBootJson,
                phase              : 'reserve',
                signerContainerFile: '',
                signerHostFile     : null
            });
        } catch (error) {
            attempt.reserve = {...attempt.reserve, failureCode: safeCode(error?.code, 'reserve-apply-failed'), outcome: 'failed'};
            section.current = attempt;
            await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
            return freeze({
                attemptId  : attempt.attemptId,
                code       : attempt.reserve.failureCode,
                originRunId: attempt.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }

        const reservedWitness = await observeLineage();
        if (reservedWitness.kind === 'fenced') {
            return freeze({attemptId: attempt.attemptId, code: reservedWitness.code, originRunId: attempt.originRunId, record: activeRecord, state: 'fenced'});
        }
        if (reservedWitness.kind !== 'reserved' ||
            reservedWitness.lineage.issuer !== attempt.issuer ||
            !reservationsEqual(reservedWitness.lineage.reservation, {attemptId: attempt.attemptId, kid: attempt.kid, originRunId: attempt.originRunId}) ||
            reservedWitness.lineage.head !== attempt.reserve.intendedNextHead) {
            return freeze({
                attemptId  : attempt.attemptId,
                code       : reservedWitness.kind === 'unavailable' ? reservedWitness.code : 'reservation-witness-mismatch',
                originRunId: attempt.originRunId,
                record     : activeRecord,
                state      : reservedWitness.kind === 'unavailable' ? 'unavailable' : 'refused'
            });
        }

        attempt.reserve = {
            ...attempt.reserve,
            failureCode  : null,
            outcome      : 'witnessed',
            witnessedAt  : stamp(),
            witnessedHead: reservedWitness.lineage.head
        };
        section.current = attempt;
        originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
    }

    // Phase 2: Create-once private key generation (or pair-check resume of existing custody), then trust bind.
    let custody;
    if (attempt.generate === null) {
        // Positive "never generated" proof in intact original attempt record; refuse if stray custody already exists.
        if (fs.existsSync(custodyPath)) {
            return freeze({
                attemptId  : attempt.attemptId,
                code       : 'custody-unexpected-existing',
                originRunId: attempt.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }

        // Persist class9.generate dispatch record durably BEFORE minting private key material.
        attempt.generate = {
            custodyPath,
            dispatchedAt: stamp(),
            failureCode : null,
            fingerprint : null,
            outcome     : 'dispatched',
            publicKey   : null,
            stagedAt    : null
        };
        section.current = attempt;
        originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);

        try {
            const privateKeyDerBase64Url = await generateKeyPair();
            custody = writePrivateCustodyFile({
                filePath: custodyPath,
                issuer  : attempt.issuer,
                kid     : attempt.kid,
                privateKeyDerBase64Url,
                target  : normalizedTarget,
                uid
            });
        } catch (error) {
            attempt.generate = {...attempt.generate, failureCode: safeCode(error?.code, 'generation-failed'), outcome: 'failed'};
            section.current  = attempt;
            await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
            return freeze({
                attemptId  : attempt.attemptId,
                code       : attempt.generate.failureCode,
                originRunId: attempt.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }

        attempt.generate = {
            ...attempt.generate,
            failureCode: null,
            fingerprint: custody.fingerprint,
            outcome    : 'staged',
            publicKey  : custody.publicKey,
            stagedAt   : stamp()
        };
        section.current = attempt;
        originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
    } else {
        // Generation was already dispatched: NEVER mint a replacement; only pair-check and reuse existing custody.
        custody = inspectPrivateCustodyFile({
            expectedFingerprint: attempt.generate.fingerprint,
            expectedIssuer     : attempt.issuer,
            expectedKid        : attempt.kid,
            expectedPublicKey  : attempt.generate.publicKey,
            expectedTarget     : normalizedTarget,
            filePath           : attempt.generate.custodyPath ?? custodyPath,
            uid
        });
        if (custody.state !== 'valid') {
            return freeze({
                attemptId  : attempt.attemptId,
                code       : custody.code,
                originRunId: attempt.originRunId,
                record     : activeRecord,
                state      : 'refused'
            });
        }
        if (attempt.generate.outcome !== 'staged' || attempt.generate.fingerprint !== custody.fingerprint) {
            attempt.generate = {
                ...attempt.generate,
                failureCode: null,
                fingerprint: custody.fingerprint,
                outcome    : 'staged',
                publicKey  : custody.publicKey,
                stagedAt   : attempt.generate.stagedAt ?? stamp()
            };
            section.current = attempt;
            originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
        }
    }

    const
        boundBootJson     = buildBoundTrustBootDescriptor({
            attemptId  : attempt.attemptId,
            issuer     : attempt.issuer,
            kid        : attempt.kid,
            originRunId: attempt.originRunId,
            publicKey  : custody.publicKey,
            target     : normalizedTarget
        }),
        intendedBoundHead = expectedBoundHead({
            attemptId  : attempt.attemptId,
            fingerprint: custody.fingerprint,
            issuer     : attempt.issuer,
            kid        : attempt.kid,
            originRunId: attempt.originRunId,
            target     : normalizedTarget
        });

    attempt.consume = {
        consumedAt          : null,
        dispatchedAt        : attempt.consume?.dispatchedAt ?? stamp(),
        expectedPreviousHead: attempt.reserve.witnessedHead ?? attempt.reserve.intendedNextHead,
        failureCode         : null,
        intendedNextHead    : intendedBoundHead,
        outcome             : 'dispatched',
        witnessedFingerprint: null,
        witnessedHead       : null
    };
    section.current = attempt;
    originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);

    try {
        await applyBoot({
            bootJson           : boundBootJson,
            phase              : 'bind',
            signerContainerFile: PUBLICATION_SIGNER_CONTAINER_PATH,
            signerHostFile     : custody.filePath
        });
    } catch (error) {
        attempt.consume = {...attempt.consume, failureCode: safeCode(error?.code, 'consume-apply-failed'), outcome: 'failed'};
        section.current = attempt;
        await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);
        return freeze({
            attemptId  : attempt.attemptId,
            code       : attempt.consume.failureCode,
            originRunId: attempt.originRunId,
            record     : activeRecord,
            state      : 'refused'
        });
    }

    const boundWitness = await observeLineage();
    if (boundWitness.kind === 'fenced') {
        return freeze({attemptId: attempt.attemptId, code: boundWitness.code, originRunId: attempt.originRunId, record: activeRecord, state: 'fenced'});
    }
    if (boundWitness.kind !== 'bound' ||
        boundWitness.lineage.issuer !== attempt.issuer ||
        !reservationsEqual(boundWitness.lineage.reservation, {attemptId: attempt.attemptId, kid: attempt.kid, originRunId: attempt.originRunId}) ||
        boundWitness.lineage.fingerprint !== custody.fingerprint ||
        boundWitness.lineage.head !== intendedBoundHead) {
        return freeze({
            attemptId  : attempt.attemptId,
            code       : boundWitness.kind === 'unavailable' ? boundWitness.code : 'consume-agreement-mismatch',
            originRunId: attempt.originRunId,
            record     : activeRecord,
            state      : boundWitness.kind === 'unavailable' ? 'unavailable' : 'refused'
        });
    }

    // Re-verify private custody still agrees with the consumed verifier generation before marking complete.
    const finalCustody = inspectPrivateCustodyFile({
        expectedFingerprint: boundWitness.lineage.fingerprint,
        expectedIssuer     : attempt.issuer,
        expectedKid        : attempt.kid,
        expectedPublicKey  : custody.publicKey,
        expectedTarget     : normalizedTarget,
        filePath           : custody.filePath,
        uid
    });
    if (finalCustody.state !== 'valid') {
        return freeze({
            attemptId  : attempt.attemptId,
            code       : finalCustody.code,
            originRunId: attempt.originRunId,
            record     : activeRecord,
            state      : 'refused'
        });
    }

    attempt.consume = {
        ...attempt.consume,
        consumedAt          : stamp(),
        failureCode         : null,
        outcome             : 'consumed',
        witnessedFingerprint: boundWitness.lineage.fingerprint,
        witnessedHead       : boundWitness.lineage.head
    };
    section.current = attempt;
    originRecord    = await saveOriginClass9(originRecord, originRecordPath, isCurrentRun, section);

    return freeze({
        attemptId  : attempt.attemptId,
        bootJson   : boundBootJson,
        custodyPath: finalCustody.filePath,
        fingerprint: finalCustody.fingerprint,
        head       : boundWitness.lineage.head,
        issuer     : attempt.issuer,
        kid        : attempt.kid,
        originRunId: attempt.originRunId,
        reconciled : false,
        record     : activeRecord,
        state      : 'bound'
    });
        });
    } catch (error) {
        return freeze({
            code : safeCode(error?.code, 'provisioning-lock-failed'),
            record,
            state: 'refused'
        });
    }
}
