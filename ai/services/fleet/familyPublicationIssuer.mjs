import crypto                            from 'node:crypto';
import fs                                from 'node:fs';
import path                              from 'node:path';
import {stringifyCanonicalJson}          from '../shared/canonicalJson.mjs';
import {createIdentityPublicationClient} from '../shared/identityPublicationClient.mjs';
import {familyLineageHead}               from '../shared/identityPublicationKeys.mjs';
import {isIdentityPublicationIdentifier,
        validateIdentityPublicationOperation}                       from '../shared/identityPublicationOperation.mjs';
import {IDENTITY_PUBLICATION_DOMAIN, IDENTITY_PUBLICATION_MAX_COMPACT_BYTES,
        IDENTITY_PUBLICATION_MEDIA_TYPE, IDENTITY_PUBLICATION_PURPOSE,
        IDENTITY_PUBLICATION_VALIDITY_MS,
        verifyIdentityPublicationSignature}                         from '../shared/identityPublicationSignature.mjs';
import {normalizeExpectedPlaneTarget, normalizeSecureMcpEndpoint} from './mcpWireParsing.mjs';
import {isSetupRunId}                                             from './setupRunRecord.mjs';

/**
 * @module ai/services/fleet/familyPublicationIssuer
 * @summary Dedicated class-9 Fleet signer, transport, and issuance entry point for identity family
 * publications. Private signing custody stays sealed to composed Fleet and never exposes a generic
 * signing interface or raw key material. Every signing and re-signing re-checks current authority,
 * exact fixed profile parameters, target, stable issuer, kid, Ed25519 custody, and the 300000 ms
 * delivery window. Dispatch custody is durably persisted before transmission; re-signing changes
 * delivery identity only, and an absent receipt never grants replay authority.
 */

/** @type {String} Ingress-relative publication write route below a plane base URL. */
export const PLANE_IDENTITY_PUBLICATION_PATH = '/mc/identity/family-publications';

const
    CUSTODY_VERSION  = 1,
    CUSTODY_KEYS     = Object.freeze(['issuer', 'kid', 'privateKey', 'target', 'version']),
    LINEAGE_KEYS     = Object.freeze(['fingerprint', 'head', 'issuer', 'reservation']),
    RESERVATION_KEYS = Object.freeze(['attemptId', 'kid', 'originRunId']),
    PROFILE_SPEC     = Object.freeze({
        algorithm : 'ed25519',
        domain    : IDENTITY_PUBLICATION_DOMAIN,
        mediaType : IDENTITY_PUBLICATION_MEDIA_TYPE,
        purpose   : IDENTITY_PUBLICATION_PURPOSE,
        validityMs: IDENTITY_PUBLICATION_VALIDITY_MS,
        version   : 1
    }),
    REDELIVERY_REASONS = new Set(['delivery-expired', 'key-rotated']),
    ISSUER_OPTION_KEYS = new Set([
        'allowPlainHttpHosts', 'authorize', 'clock', 'composedFleet', 'deliveryEvidence',
        'endpoint', 'fetchImpl', 'issuer', 'journal', 'resolveSigner', 'resolveVerifierTrust', 'target'
    ]),
    ISSUE_REQUEST_KEYS = new Set([
        'authorityContext', 'expectedIssuer', 'expectedKid', 'expectedLineage',
        'expectedTarget', 'operationId', 'profile'
    ]),
    REDELIVER_REQUEST_KEYS = new Set([
        'authorityContext', 'expectedIssuer', 'expectedKid', 'expectedLineage',
        'expectedTarget', 'operationId', 'profile', 'reason'
    ]),
    RECONCILE_REQUEST_KEYS = new Set(['expectedLineage', 'operationId']),
    VERIFIER_TRUST_KEYS    = Object.freeze(['issuer', 'keys', 'lineage', 'state', 'target']),
    TRUST_KEY_ENTRY_KEYS   = Object.freeze(['fingerprint', 'kid']),
    DELIVERY_RECORD_KEYS   = Object.freeze(['digest', 'expiresAt', 'fingerprint', 'issuedAt', 'kid', 'operationId', 'outcome']),
    DELIVERY_OUTCOMES      = new Set([
        'accepted', 'ambiguous', 'conflict', 'idempotent', 'in-flight',
        'refused', 'refused-outside-validity', 'refused-untrusted-envelope'
    ]),
    SAFE_CODE_RE       = /^[a-z0-9][a-z0-9-]{0,63}$/,
    BASE64URL_RE       = /^[A-Za-z0-9_-]+$/,
    FINGERPRINT_RE     = /^sha256:[a-f0-9]{64}$/,
    CUSTODY_SECRETS    = new WeakMap();

/** @summary Checks a closed plain object shape without inheriting prototype keys. */
const exact = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** @summary Rejects non-plain objects or unknown input keys at strict entry points. */
const hasOnlyKeys = (value, allowed) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).every(key => allowed.has(key));

/** @summary Checks a safe non-negative integer representable as a finite Date millisecond timestamp. */
const validClockMs = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) &&
    Number.isFinite(new Date(value).getTime()) && value + IDENTITY_PUBLICATION_VALIDITY_MS <= Number.MAX_SAFE_INTEGER;

/** @summary Returns a bounded error without exposing custody bytes, keys, tokens, or envelopes. */
function refused(code) {
    return Object.assign(new Error('Family publication issuer refused: ' + code), {code});
}

/** @summary Clamps diagnostic codes to bounded identifiers so remote or error text never leaks secrets. */
function safeCode(value, fallback) {
    return typeof value === 'string' && SAFE_CODE_RE.test(value) ? value : fallback;
}

/** @summary Freezes a detached status or result object recursively. */
function freeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze);
        Object.freeze(value);
    }
    return value;
}

/** @summary Derives canonical sha256 SPKI DER fingerprint from a public or private Ed25519 key. */
function ed25519Fingerprint(key) {
    const publicKey = key.type === 'public' ? key : crypto.createPublicKey(key);
    if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
        throw refused('signer-invalid');
    }
    const spkiDer = publicKey.export({format: 'der', type: 'spki'});
    return {
        publicKey,
        fingerprint: `sha256:${crypto.createHash('sha256').update(spkiDer).digest('hex')}`
    };
}

/** @summary Resolves a path canonically when present on disk, or lexically when absent. */
function canonicalPath(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
    const resolved = path.resolve(targetPath.trim());
    try {
        return fs.realpathSync(resolved);
    } catch {
        return resolved;
    }
}

/** @summary Checks whether candidatePath equals or lies beneath any forbidden credential path. */
function matchesForbiddenPath(candidateRealPath, forbiddenPaths) {
    for (const rawForbidden of forbiddenPaths) {
        const forbidden = canonicalPath(rawForbidden);
        if (!forbidden) continue;
        if (candidateRealPath === forbidden || candidateRealPath.startsWith(forbidden + path.sep)) {
            return true;
        }
    }
    return false;
}

/** @summary Validates expectedLineage against the independently held plane target and issuer. */
function validateExpectedLineage(value, target, issuer) {
    if (!exact(value, LINEAGE_KEYS) || !exact(value.reservation, RESERVATION_KEYS)) return null;
    if (value.issuer !== issuer || !isIdentityPublicationIdentifier(value.reservation.kid) ||
        !isSetupRunId(value.reservation.originRunId) ||
        typeof value.reservation.attemptId !== 'string' || !value.reservation.attemptId ||
        value.reservation.attemptId.trim() !== value.reservation.attemptId ||
        /[\u0000-\u001f\u007f]/u.test(value.reservation.attemptId) ||
        typeof value.fingerprint !== 'string' || !FINGERPRINT_RE.test(value.fingerprint)) {
        return null;
    }
    if (value.head !== familyLineageHead({planeId: target.planeId, ...value})) return null;
    return JSON.parse(stringifyCanonicalJson(value));
}

/** @summary Validates an independently qualified verifier-trust generation observation. */
function validateVerifierTrust(value, expectedTarget, expectedIssuer, lineage) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.state !== 'available') {
        const code = value && typeof value === 'object' && value.state === 'unavailable'
            ? safeCode(value.code, 'verifier-trust-unavailable')
            : 'verifier-trust-unavailable';
        return {code, valid: false};
    }
    if (!exact(value, VERIFIER_TRUST_KEYS)) {
        return {code: 'verifier-trust-mismatch', valid: false};
    }
    const trustTarget  = normalizeExpectedPlaneTarget(value.target);
    const trustLineage = validateExpectedLineage(value.lineage, expectedTarget, expectedIssuer);
    if (!trustTarget || trustTarget.planeId !== expectedTarget.planeId || trustTarget.dataRoot !== expectedTarget.dataRoot ||
        value.issuer !== expectedIssuer || !trustLineage ||
        stringifyCanonicalJson(trustLineage) !== stringifyCanonicalJson(lineage) ||
        !Array.isArray(value.keys) || value.keys.length === 0) {
        return {code: 'verifier-trust-mismatch', valid: false};
    }
    const trustedKeys = new Map();
    for (const entry of value.keys) {
        if (!exact(entry, TRUST_KEY_ENTRY_KEYS) || !isIdentityPublicationIdentifier(entry.kid) ||
            typeof entry.fingerprint !== 'string' || !FINGERPRINT_RE.test(entry.fingerprint) ||
            trustedKeys.has(entry.kid)) {
            return {code: 'verifier-trust-mismatch', valid: false};
        }
        trustedKeys.set(entry.kid, entry.fingerprint);
    }
    if (trustedKeys.has(lineage.reservation.kid) && trustedKeys.get(lineage.reservation.kid) !== lineage.fingerprint) {
        return {code: 'verifier-trust-mismatch', valid: false};
    }
    return {trustedKeys, valid: true};
}

/** @summary Validates a retained secret-free delivery-evidence record for one dispatched operation. */
function validateDeliveryRecord(record, operationId, digest) {
    if (!exact(record, DELIVERY_RECORD_KEYS)) return null;
    if (record.operationId !== operationId || record.digest !== digest ||
        !isIdentityPublicationIdentifier(record.kid) ||
        typeof record.fingerprint !== 'string' || !FINGERPRINT_RE.test(record.fingerprint) ||
        !validClockMs(record.issuedAt) || !Number.isSafeInteger(record.expiresAt) ||
        record.expiresAt - record.issuedAt !== IDENTITY_PUBLICATION_VALIDITY_MS ||
        !DELIVERY_OUTCOMES.has(record.outcome)) {
        return null;
    }
    return Object.freeze({...record});
}

/** @summary Rejects any caller attempt to override fixed class-9 signing profile parameters. */
function validateProfile(profile) {
    if (profile === null || profile === undefined) return true;
    if (typeof profile !== 'object' || Array.isArray(profile) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(profile))) return false;
    for (const [key, value] of Object.entries(profile)) {
        if (!Object.hasOwn(PROFILE_SPEC, key) || PROFILE_SPEC[key] !== value) return false;
    }
    return true;
}

/** @summary Derives a Bridge Ed25519 key fingerprint when present, without ever creating a key file. */
function readBridgeFingerprint(pemOrKeyText) {
    if (typeof pemOrKeyText !== 'string' || !pemOrKeyText.trim()) return null;
    try {
        const key = crypto.createPrivateKey(pemOrKeyText);
        if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') return null;
        return ed25519Fingerprint(key).fingerprint;
    } catch {
        return null;
    }
}

/** @summary Reads a non-empty secret text file best-effort for non-alias comparison. */
function readSecretBestEffort(filePath, readFile) {
    if (typeof filePath !== 'string' || !filePath.trim()) return '';
    try {
        return String(readFile(filePath.trim())).trim();
    } catch {
        return '';
    }
}

/**
 * @summary Resolves the authenticated class-9 publication endpoint beneath a plane base URL.
 * Enforces the shared HTTPS/loopback/declared-internal-host policy and rejects credentials in URLs.
 * @param {String} planeBase Canonical or raw plane base URL (e.g. `http://ingress:8080`).
 * @param {Object} [options]
 * @param {String[]} [options.allowPlainHttpHosts=[]] Deployment-declared confidential internal hosts.
 * @returns {String|null} Canonical `<base>/mc/identity/family-publications` URL, or null.
 */
export function resolveFamilyPublicationEndpoint(planeBase, {allowPlainHttpHosts = []} = {}) {
    const normalized = normalizeSecureMcpEndpoint(planeBase, {allowPlainHttpHosts});
    if (!normalized) return null;
    return `${normalized}${PLANE_IDENTITY_PUBLICATION_PATH}`;
}

/**
 * @summary Loads and seals composed Fleet's owner-only class-9 Ed25519 signing custody file.
 * Enforces regular non-symlink owner-only file permissions (`O_NOFOLLOW`, uid, zero group/other
 * bits), canonical JSON shape, target/issuer binding, Ed25519 PKCS8 DER validity, and strict
 * non-alias checks against bootstrap, bridge, bearer, and launch credentials. Private key bytes
 * remain encapsulated in a module-private WeakMap and never appear on the returned handle or errors.
 * @param {Object} options
 * @param {String} options.signerFile Absolute path to the owner-only class-9 custody file.
 * @param {Object} options.expectedTarget Independently resolved `{planeId, dataRoot}`.
 * @param {String|null} [options.expectedIssuer=null] Optional independently expected stable issuer.
 * @param {Number} [options.uid=process.getuid?.()] Expected numeric file owner UID.
 * @param {String[]} [options.forbiddenPaths=[]] Paths/directories of non-class-9 credentials.
 * @param {String[]} [options.forbiddenPublicKeyFingerprints=[]] SPKI SHA-256 fingerprints (e.g. Bridge key).
 * @param {String[]} [options.forbiddenSecrets=[]] Secret values that cannot be reused as class-9 custody.
 * @returns {Readonly<Object>} Sealed secret-free custody handle (`{target, issuer, kid, fingerprint, custodySource}`).
 */
export function loadClass9SignerCustody({
    signerFile,
    expectedTarget,
    expectedIssuer = null,
    uid = process.getuid?.(),
    forbiddenPaths = [],
    forbiddenPublicKeyFingerprints = [],
    forbiddenSecrets = []
} = {}) {
    const target = normalizeExpectedPlaneTarget(expectedTarget);
    if (typeof signerFile !== 'string' || !path.isAbsolute(signerFile) || !target ||
        !Number.isInteger(uid) ||
        (expectedIssuer !== null && !isIdentityPublicationIdentifier(expectedIssuer))) {
        throw refused('invalid-signer-binding');
    }

    let realFile;
    try {
        realFile = fs.realpathSync(signerFile);
    } catch (error) {
        throw refused(error?.code === 'ENOENT' ? 'signer-missing' : 'signer-unreadable');
    }
    if (matchesForbiddenPath(realFile, forbiddenPaths)) {
        throw refused('signer-credential-reuse');
    }

    let fd, raw;
    try {
        fd = fs.openSync(signerFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077)) {
            throw refused('signer-custody-unproved');
        }
        raw = fs.readFileSync(fd, 'utf8');
    } catch (error) {
        if (error?.code === 'signer-custody-unproved') throw error;
        if (error?.code === 'ELOOP') throw refused('signer-custody-unproved');
        throw refused(error?.code === 'ENOENT' ? 'signer-missing' : 'signer-unreadable');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }

    const
        trimmed            = raw.trim(),
        forbiddenSecretSet = new Set(forbiddenSecrets.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim())),
        forbiddenKeySet    = new Set(forbiddenPublicKeyFingerprints.filter(fp => typeof fp === 'string' && FINGERPRINT_RE.test(fp)));

    if (!trimmed || forbiddenSecretSet.has(trimmed)) {
        throw refused('signer-credential-reuse');
    }

    // Catch raw Bridge PEM files copied into a different path before rejecting as non-JSON.
    const rawPemFingerprint = readBridgeFingerprint(trimmed);
    if (rawPemFingerprint && forbiddenKeySet.has(rawPemFingerprint)) {
        throw refused('signer-aliases-bridge-key');
    }

    let parsed;
    try {
        parsed = JSON.parse(trimmed);
        const canonical = stringifyCanonicalJson(parsed);
        if (raw !== canonical && raw !== canonical + '\n') throw new Error();
    } catch {
        throw refused('signer-invalid');
    }

    if (!exact(parsed, CUSTODY_KEYS) || parsed.version !== CUSTODY_VERSION) {
        throw refused('signer-invalid');
    }

    const custodyTarget = normalizeExpectedPlaneTarget(parsed.target);
    if (!custodyTarget) throw refused('signer-invalid');
    if (custodyTarget.planeId !== target.planeId || custodyTarget.dataRoot !== target.dataRoot) {
        throw refused('signer-target-mismatch');
    }

    if (!isIdentityPublicationIdentifier(parsed.issuer) || !isIdentityPublicationIdentifier(parsed.kid)) {
        throw refused('signer-invalid');
    }
    if (expectedIssuer !== null && parsed.issuer !== expectedIssuer) {
        throw refused('signer-issuer-mismatch');
    }

    if (typeof parsed.privateKey !== 'string' || !parsed.privateKey) {
        throw refused('signer-invalid');
    }
    if (forbiddenSecretSet.has(parsed.privateKey.trim())) {
        throw refused('signer-credential-reuse');
    }
    if (!BASE64URL_RE.test(parsed.privateKey)) {
        throw refused('signer-invalid');
    }

    let privateKey, publicKey, fingerprint;
    try {
        const der = Buffer.from(parsed.privateKey, 'base64url');
        if (!der.length || der.toString('base64url') !== parsed.privateKey) throw new Error();
        privateKey = crypto.createPrivateKey({key: der, format: 'der', type: 'pkcs8'});
        if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519' ||
            !privateKey.export({format: 'der', type: 'pkcs8'}).equals(der)) {
            throw new Error();
        }
        ({publicKey, fingerprint} = ed25519Fingerprint(privateKey));
    } catch {
        throw refused('signer-invalid');
    }

    if (forbiddenKeySet.has(fingerprint)) {
        throw refused('signer-aliases-bridge-key');
    }

    const handle = freeze({
        custodySource: 'composed-fleet-file',
        fingerprint,
        issuer       : parsed.issuer,
        kid          : parsed.kid,
        target       : custodyTarget
    });

    CUSTODY_SECRETS.set(handle, Object.freeze({
        fingerprint,
        issuer: parsed.issuer,
        kid   : parsed.kid,
        privateKey,
        publicKey,
        target: custodyTarget
    }));

    return handle;
}

/**
 * @summary Resolves composed Fleet's class-9 signing custody from the resolved Tier-1 config tree, enforcing
 * non-alias teeth against bootstrap, bridge, bearer, and launch credentials. Returns `null` when
 * `fleet.identityPublicationSignerFile` is empty (honest unprovisioned interim composition).
 * @param {Object} options
 * @param {Object} options.aiConfig Resolved Tier-1 `AiConfig` tree.
 * @param {Object} options.expectedTarget Independently verified `{planeId, dataRoot}`.
 * @param {String|null} [options.expectedIssuer=null] Optional expected stable issuer.
 * @param {Function} [options.readFile] Optional file-read seam for Bridge/bootstrap non-alias checks.
 * @param {Number} [options.uid=process.getuid?.()] Expected owner UID.
 * @returns {Readonly<Object>|null} Sealed class-9 custody handle, or null when unprovisioned.
 */
export function resolveComposedFleetPublicationCustody({
    aiConfig,
    expectedTarget,
    expectedIssuer = null,
    readFile = null,
    uid = process.getuid?.()
} = {}) {
    const signerFile = aiConfig.fleet.identityPublicationSignerFile.trim();
    if (!signerFile) return null;

    const
        read           = readFile ?? (targetPath => fs.readFileSync(targetPath, 'utf8')),
        fleetDir       = aiConfig.fleet.dataDir.trim(),
        bridgeKeyFile  = fleetDir ? path.join(fleetDir, 'signing.key') : '',
        forbiddenPaths = [
            aiConfig.fleet.admissionTokenFile,
            aiConfig.auth.providerBootstrapPatFile,
            aiConfig.fleet.planeBearerFile,
            aiConfig.fleet.planeAdmissionBearerFile,
            aiConfig.fleet.viewerMcAuthorizationFile,
            bridgeKeyFile,
            fleetDir ? path.join(fleetDir, 'fleet.key') : '',
            fleetDir ? path.join(fleetDir, 'credentials.enc') : '',
            fleetDir ? path.join(fleetDir, 'launch-admission') : ''
        ].filter(Boolean),
        forbiddenPublicKeyFingerprints = [],
        forbiddenSecrets = [
            aiConfig.fleet.bearer,
            aiConfig.fleet.planeBearer,
            aiConfig.fleet.planeAdmissionBearer,
            aiConfig.fleet.viewerMcAuthorization,
            aiConfig.fleet.signingKey,
            aiConfig.auth.providerBootstrapPat,
            readSecretBestEffort(aiConfig.fleet.admissionTokenFile, read),
            readSecretBestEffort(aiConfig.auth.providerBootstrapPatFile, read),
            readSecretBestEffort(aiConfig.fleet.planeBearerFile, read),
            readSecretBestEffort(aiConfig.fleet.planeAdmissionBearerFile, read),
            readSecretBestEffort(aiConfig.fleet.viewerMcAuthorizationFile, read)
        ].filter(Boolean);

    const envBridgeFp = readBridgeFingerprint(aiConfig.fleet.signingKey);
    if (envBridgeFp) forbiddenPublicKeyFingerprints.push(envBridgeFp);

    if (bridgeKeyFile) {
        const fileBridgeFp = readBridgeFingerprint(readSecretBestEffort(bridgeKeyFile, read));
        if (fileBridgeFp) forbiddenPublicKeyFingerprints.push(fileBridgeFp);
    }

    return loadClass9SignerCustody({
        expectedIssuer,
        expectedTarget,
        forbiddenPaths,
        forbiddenPublicKeyFingerprints,
        forbiddenSecrets,
        signerFile,
        uid
    });
}

/**
 * @summary Enforces composed-Fleet custody isolation at non-composed entrypoints (`devFleetServer.mjs`):
 * only composed Fleet may receive class-9 signing custody. Refuses boot if
 * `fleet.identityPublicationSignerFile` is configured on a non-composed host relay.
 * @param {Object} options
 * @param {Object} options.aiConfig Resolved Tier-1 `AiConfig` tree.
 * @returns {void}
 */
export function assertNonComposedFleetHasNoPublicationCustody({aiConfig} = {}) {
    if (aiConfig.fleet.identityPublicationSignerFile.trim() !== '') {
        throw refused('composed-fleet-only');
    }
}

/**
 * @summary Creates composed Fleet's dedicated class-9 family-publication issuer.
 * Exposes `issue`, `redeliver`, `reconcile`, and secret-free `getStatus` only — no generic signing
 * API exists. Every signing and re-signing checks current authority and current sealed custody at
 * the issuance entry point, writes dispatch custody before transmission, preserves logical operation
 * bytes across re-signing, and refuses to treat an absent receipt as authority to replay.
 * @param {Object} options
 * @param {Boolean} options.composedFleet Must be strictly `true`; non-composed callers refuse.
 * @param {Object} options.target Independently resolved `{planeId, dataRoot}`.
 * @param {String} options.issuer Stable Fleet publication issuer identifier.
 * @param {String} options.endpoint Authenticated `POST .../identity/family-publications` URL.
 * @param {String[]} [options.allowPlainHttpHosts=[]] Deployment-declared confidential internal hosts.
 * @param {Object} options.journal Opened `openFamilyPublicationJournal` instance.
 * @param {Function} options.resolveSigner Returns the current sealed class-9 custody handle.
 * @param {Function} options.resolveVerifierTrust Independently reads the verifier's consumed trust generation (`{state: 'available', target, issuer, lineage, keys: [{kid, fingerprint}]}`).
 * @param {Function} options.authorize Async/sync authority check returning `{authorized: true}`.
 * @param {Object} [options.deliveryEvidence] Optional retained delivery-evidence store `{read(operationId), record(operationId, entry)}`.
 * @param {Function} [options.fetchImpl=globalThis.fetch] Explicit HTTP transport seam.
 * @param {Function} [options.clock=Date.now] Shared wall-clock reader returning Unix ms.
 * @returns {Readonly<Object>} Dedicated issuer `{issue, redeliver, reconcile, getStatus}`.
 */
export function createFamilyPublicationIssuer(options = {}) {
    if (!hasOnlyKeys(options, ISSUER_OPTION_KEYS)) throw refused('invalid-issuer-binding');
    const {
        composedFleet,
        target,
        issuer,
        endpoint,
        allowPlainHttpHosts = [],
        journal,
        resolveSigner,
        resolveVerifierTrust,
        authorize,
        deliveryEvidence = null,
        fetchImpl = globalThis.fetch,
        clock = Date.now
    } = options;
    if (composedFleet !== true) throw refused('composed-fleet-required');

    const normalizedTarget   = normalizeExpectedPlaneTarget(target);
    const normalizedEndpoint = normalizeSecureMcpEndpoint(endpoint, {allowPlainHttpHosts});
    const validPath          = normalizedEndpoint !== null && new URL(normalizedEndpoint).pathname.endsWith('/identity/family-publications');
    const validStore         = deliveryEvidence === null ||
        (typeof deliveryEvidence === 'object' && typeof deliveryEvidence.read === 'function' && typeof deliveryEvidence.record === 'function');

    if (!normalizedTarget || !isIdentityPublicationIdentifier(issuer) || !validPath || !validStore ||
        !journal || typeof journal.read !== 'function' || typeof journal.recordDispatch !== 'function' ||
        typeof journal.reconcile !== 'function' || typeof resolveSigner !== 'function' ||
        typeof resolveVerifierTrust !== 'function' || typeof authorize !== 'function' ||
        typeof fetchImpl !== 'function' || typeof clock !== 'function') {
        throw refused('invalid-issuer-binding');
    }

    const internalDeliveries = new Map();
    const deliveryStore      = deliveryEvidence ?? {
        read  : operationId => internalDeliveries.get(operationId) ?? null,
        record: (operationId, entry) => internalDeliveries.set(operationId, Object.freeze({...entry}))
    };

    /** @summary Persists secret-free delivery evidence for the current signed attempt. */
    function recordDeliveryEvidence(operationId, digest, {kid, fingerprint, issuedAt, expiresAt}, outcome) {
        try {
            deliveryStore.record(operationId, Object.freeze({
                digest,
                expiresAt,
                fingerprint,
                issuedAt,
                kid,
                operationId,
                outcome
            }));
        } catch {
            // Delivery evidence failure never leaks secrets; absent evidence fails closed on redeliver.
        }
    }

    /** @summary Reconciles an already-dispatched operation read-only and maps its outcome. */
    async function reconcileDispatched(operationId, lineage, digest, delivery = null, lostAckCode = 'absent-receipt-no-replay-authority', onNotFoundState = 'reconcile-required') {
        const reconciled = await journal.reconcile(operationId, lineage);
        if (reconciled.state === 'accepted') {
            return freeze({
                state     : 'accepted',
                reconciled: true,
                operationId,
                digest,
                receipt   : reconciled.receipt,
                ...(delivery ? {delivery} : {})
            });
        }
        if (reconciled.state === 'conflict') {
            return freeze({state: 'conflict', code: safeCode(reconciled.code, 'reconcile-conflict'), operationId, digest});
        }
        if (reconciled.state === 'not-found') {
            return freeze({
                state: onNotFoundState,
                code : lostAckCode,
                operationId,
                digest,
                ...(delivery ? {delivery} : {})
            });
        }
        return freeze({
            state: onNotFoundState === 'ambiguous' ? 'ambiguous' : 'unavailable',
            code : safeCode(reconciled.code, 'publication-observation-unavailable'),
            operationId,
            digest,
            ...(delivery ? {delivery} : {})
        });
    }

    /** @summary Single internal issuance entry point shared by first delivery and explicit re-signing. */
    async function signAndDeliver(request, resigning) {
        const allowedKeys = resigning ? REDELIVER_REQUEST_KEYS : ISSUE_REQUEST_KEYS;
        if (!hasOnlyKeys(request, allowedKeys)) {
            return freeze({state: 'refused', code: 'unknown-issuance-input'});
        }

        const {
            authorityContext = null,
            expectedIssuer   = null,
            expectedKid      = null,
            expectedLineage,
            expectedTarget   = null,
            operationId,
            profile          = null,
            reason           = null
        } = request;

        if (!isIdentityPublicationIdentifier(operationId)) {
            return freeze({state: 'refused', code: 'invalid-operation-id'});
        }
        if (!validateProfile(profile)) {
            return freeze({state: 'refused', code: 'invalid-signing-profile', operationId});
        }
        if (expectedTarget !== null) {
            const checkedTarget = normalizeExpectedPlaneTarget(expectedTarget);
            if (!checkedTarget || checkedTarget.planeId !== normalizedTarget.planeId || checkedTarget.dataRoot !== normalizedTarget.dataRoot) {
                return freeze({state: 'refused', code: 'target-mismatch', operationId});
            }
        }
        if (expectedIssuer !== null && expectedIssuer !== issuer) {
            return freeze({state: 'refused', code: 'issuer-mismatch', operationId});
        }
        if (expectedKid !== null && !isIdentityPublicationIdentifier(expectedKid)) {
            return freeze({state: 'refused', code: 'invalid-kid', operationId});
        }
        const lineage = validateExpectedLineage(expectedLineage, normalizedTarget, issuer);
        if (!lineage) {
            return freeze({state: 'refused', code: 'invalid-expected-lineage', operationId});
        }
        if (resigning && !REDELIVERY_REASONS.has(reason)) {
            return freeze({state: 'refused', code: 'absent-receipt-no-replay-authority', operationId});
        }

        let retained;
        try {
            retained = journal.read(operationId);
        } catch (error) {
            return freeze({state: 'refused', code: safeCode(error?.code, 'journal-unavailable'), operationId});
        }

        let checked;
        try {
            checked = validateIdentityPublicationOperation(JSON.parse(retained.canonicalOperation));
        } catch {
            return freeze({state: 'refused', code: 'retained-operation-invalid', operationId});
        }
        if (!checked.valid || checked.canonicalOperation !== retained.canonicalOperation || checked.digest !== retained.digest) {
            return freeze({state: 'refused', code: 'retained-operation-invalid', operationId});
        }

        if (retained.state === 'accepted') {
            return freeze({state: 'already-accepted', operationId, digest: checked.digest, receipt: retained.receipt});
        }

        if (!resigning && retained.state === 'dispatched') {
            return reconcileDispatched(operationId, lineage, checked.digest);
        }

        let priorDelivery = null;
        if (resigning) {
            if (retained.state !== 'dispatched') {
                return freeze({state: 'refused', code: 'dispatch-custody-required', operationId, digest: checked.digest});
            }
            const preReconcileNow = clock();
            const prior           = await journal.reconcile(operationId, lineage);
            if (prior.state === 'accepted') {
                return freeze({state: 'accepted', reconciled: true, operationId, digest: checked.digest, receipt: prior.receipt});
            }
            if (prior.state === 'conflict') {
                return freeze({state: 'conflict', code: safeCode(prior.code, 'reconcile-conflict'), operationId, digest: checked.digest});
            }
            if (prior.state !== 'not-found') {
                return freeze({state: 'unavailable', code: safeCode(prior.code, 'publication-observation-unavailable'), operationId, digest: checked.digest});
            }
            let rawDelivery;
            try {
                rawDelivery = await deliveryStore.read(operationId);
            } catch {
                return freeze({state: 'refused', code: 'redelivery-unproved', operationId, digest: checked.digest});
            }
            priorDelivery = validateDeliveryRecord(rawDelivery, operationId, checked.digest);
            if (!priorDelivery) {
                return freeze({state: 'refused', code: 'redelivery-unproved', operationId, digest: checked.digest});
            }
            if (reason === 'delivery-expired') {
                if (!validClockMs(preReconcileNow)) {
                    return freeze({state: 'refused', code: 'clock-unavailable', operationId, digest: checked.digest});
                }
                if (priorDelivery.outcome !== 'refused-outside-validity' && preReconcileNow < priorDelivery.expiresAt) {
                    return freeze({state: 'refused', code: 'redelivery-unproved', operationId, digest: checked.digest});
                }
            }
        }

        // Fresh authority proof at the actual issuance entry point for EVERY signing and re-signing.
        let authResult;
        try {
            authResult = await authorize({
                authorityContext,
                canonicalOperation: checked.canonicalOperation,
                digest            : checked.digest,
                issuer,
                operation         : checked.operation,
                operationId,
                phase             : retained.state,
                resigning,
                target            : normalizedTarget
            });
        } catch (error) {
            return freeze({state: 'refused', code: safeCode(error?.code, 'authority-unavailable'), operationId, digest: checked.digest});
        }
        if (!authResult || authResult.authorized !== true) {
            return freeze({state: 'refused', code: safeCode(authResult?.code, 'authority-refused'), operationId, digest: checked.digest});
        }

        // Fresh class-9 signing custody verification on EVERY signing and re-signing.
        let custodyHandle;
        try {
            custodyHandle = await resolveSigner({
                expectedLineage: lineage,
                issuer,
                operationId,
                resigning,
                target         : normalizedTarget
            });
        } catch (error) {
            return freeze({state: 'refused', code: safeCode(error?.code, 'signer-unavailable'), operationId, digest: checked.digest});
        }

        const secret = CUSTODY_SECRETS.get(custodyHandle);
        if (!secret) {
            return freeze({state: 'refused', code: 'invalid-signer-custody', operationId, digest: checked.digest});
        }
        if (secret.target.planeId !== normalizedTarget.planeId || secret.target.dataRoot !== normalizedTarget.dataRoot) {
            return freeze({state: 'refused', code: 'signer-target-mismatch', operationId, digest: checked.digest});
        }
        if (secret.issuer !== issuer) {
            return freeze({state: 'refused', code: 'signer-issuer-mismatch', operationId, digest: checked.digest});
        }
        if (!isIdentityPublicationIdentifier(secret.kid) ||
            !(secret.privateKey instanceof crypto.KeyObject) ||
            secret.privateKey.type !== 'private' || secret.privateKey.asymmetricKeyType !== 'ed25519') {
            return freeze({state: 'refused', code: 'signer-invalid', operationId, digest: checked.digest});
        }
        if (expectedKid !== null && secret.kid !== expectedKid) {
            return freeze({state: 'refused', code: 'signer-kid-mismatch', operationId, digest: checked.digest});
        }
        if (secret.kid === lineage.reservation.kid && secret.fingerprint !== lineage.fingerprint) {
            return freeze({state: 'refused', code: 'signer-key-mismatch', operationId, digest: checked.digest});
        }

        // Independently bind EVERY signing key to the verifier's consumed trust generation before signing.
        let rawVerifierTrust;
        try {
            rawVerifierTrust = await resolveVerifierTrust({
                expectedLineage: lineage,
                issuer,
                operationId,
                resigning,
                target         : normalizedTarget
            });
        } catch (error) {
            return freeze({state: 'refused', code: safeCode(error?.code, 'verifier-trust-unavailable'), operationId, digest: checked.digest});
        }
        const verifierTrust = validateVerifierTrust(rawVerifierTrust, normalizedTarget, issuer, lineage);
        if (!verifierTrust.valid) {
            return freeze({state: 'refused', code: verifierTrust.code, operationId, digest: checked.digest});
        }
        if (!verifierTrust.trustedKeys.has(secret.kid)) {
            return freeze({state: 'refused', code: 'signer-not-trusted-by-verifier', operationId, digest: checked.digest});
        }
        if (verifierTrust.trustedKeys.get(secret.kid) !== secret.fingerprint) {
            return freeze({state: 'refused', code: 'signer-key-mismatch', operationId, digest: checked.digest});
        }

        if (resigning && reason === 'key-rotated') {
            const keyChanged       = secret.kid !== priorDelivery.kid || secret.fingerprint !== priorDelivery.fingerprint;
            const priorInvalidated = priorDelivery.outcome === 'refused-untrusted-envelope' ||
                !verifierTrust.trustedKeys.has(priorDelivery.kid) ||
                verifierTrust.trustedKeys.get(priorDelivery.kid) !== priorDelivery.fingerprint;
            if (!keyChanged || !priorInvalidated) {
                return freeze({state: 'refused', code: 'redelivery-unproved', operationId, digest: checked.digest});
            }
        }

        const now = clock();
        if (!validClockMs(now)) {
            return freeze({state: 'refused', code: 'clock-unavailable', operationId, digest: checked.digest});
        }
        if (resigning && reason === 'delivery-expired' &&
            priorDelivery.outcome !== 'refused-outside-validity' && now < priorDelivery.expiresAt) {
            return freeze({state: 'refused', code: 'redelivery-unproved', operationId, digest: checked.digest});
        }

        const
            expiresAt = now + IDENTITY_PUBLICATION_VALIDITY_MS,
            envelope  = {
                audience : normalizedTarget.planeId,
                expiresAt,
                issuedAt : now,
                issuer,
                kid      : secret.kid,
                operation: checked.operation,
                purpose  : IDENTITY_PUBLICATION_PURPOSE,
                version  : 1
            },
            payloadBytes     = Buffer.from(stringifyCanonicalJson(envelope), 'utf8'),
            encodedPayload   = payloadBytes.toString('base64url');

        if (Buffer.byteLength(encodedPayload, 'utf8') + 1 + 86 > IDENTITY_PUBLICATION_MAX_COMPACT_BYTES) {
            return freeze({state: 'refused', code: 'envelope-too-large', operationId, digest: checked.digest});
        }

        // Write durable dispatch custody BEFORE signing or transmitting anything.
        if (!resigning) {
            let dispatched;
            try {
                dispatched = journal.recordDispatch(operationId);
            } catch (error) {
                return freeze({state: 'refused', code: safeCode(error?.code, 'dispatch-custody-refused'), operationId, digest: checked.digest});
            }
            if (dispatched.canonicalOperation !== checked.canonicalOperation || dispatched.digest !== checked.digest) {
                return freeze({state: 'conflict', code: 'custody-changed', operationId, digest: checked.digest});
            }
            if (dispatched.state === 'already-accepted') {
                return freeze({state: 'already-accepted', operationId, digest: checked.digest, receipt: dispatched.receipt});
            }
            if (dispatched.state === 'already-dispatched') {
                return reconcileDispatched(operationId, lineage, checked.digest);
            }
        } else {
            let current;
            try {
                current = journal.read(operationId);
            } catch (error) {
                return freeze({state: 'refused', code: safeCode(error?.code, 'journal-unavailable'), operationId, digest: checked.digest});
            }
            if (current.state === 'accepted') {
                return freeze({state: 'already-accepted', operationId, digest: checked.digest, receipt: current.receipt});
            }
            if (current.state !== 'dispatched' || current.canonicalOperation !== checked.canonicalOperation || current.digest !== checked.digest) {
                return freeze({state: 'conflict', code: 'custody-changed', operationId, digest: checked.digest});
            }
        }

        const
            signedBytes = Buffer.concat([Buffer.from(IDENTITY_PUBLICATION_DOMAIN + '\0', 'utf8'), payloadBytes]),
            signature   = crypto.sign(null, signedBytes, secret.privateKey),
            token       = `${encodedPayload}.${signature.toString('base64url')}`,
            selfCheck   = verifyIdentityPublicationSignature(token, {
                audience  : normalizedTarget.planeId,
                issuer,
                now,
                publicKeys: new Map([[secret.kid, secret.publicKey]])
            }),
            delivery     = Object.freeze({expiresAt, issuedAt: now, kid: secret.kid}),
            deliveryMeta = {expiresAt, fingerprint: secret.fingerprint, issuedAt: now, kid: secret.kid};

        if (!selfCheck.authenticated) {
            return freeze({state: 'refused', code: safeCode(selfCheck.code, 'signature-self-check-failed'), operationId, digest: checked.digest});
        }

        recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'in-flight');

        let response, body;
        try {
            response = await fetchImpl(normalizedEndpoint, {
                body   : token,
                headers: {
                    accept        : 'application/json',
                    'content-type': IDENTITY_PUBLICATION_MEDIA_TYPE
                },
                method : 'POST'
            });
            const text = await response.text();
            body = text ? JSON.parse(text) : null;
        } catch {
            recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'ambiguous');
            const settled = await reconcileDispatched(operationId, lineage, checked.digest, delivery, 'acknowledgement-lost', 'ambiguous');
            if (settled.state === 'accepted') {
                recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'accepted');
            }
            return settled;
        }

        if ((response.status === 201 && body?.state === 'accepted') || (response.status === 200 && body?.state === 'idempotent')) {
            if (body.receipt?.operationId !== operationId || body.receipt?.kind !== checked.operation.kind) {
                recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'ambiguous');
                return reconcileDispatched(operationId, lineage, checked.digest, delivery, 'receipt-mismatch', 'ambiguous');
            }
            const settled = await journal.reconcile(operationId, lineage);
            if (settled.state === 'accepted') {
                recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, body.state);
                return freeze({
                    delivery,
                    digest : checked.digest,
                    operationId,
                    receipt: settled.receipt,
                    state  : body.state
                });
            }
            if (settled.state === 'conflict') {
                recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'conflict');
                return freeze({state: 'conflict', code: safeCode(settled.code, 'receipt-mismatch'), operationId, digest: checked.digest, delivery});
            }
            recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'ambiguous');
            return freeze({state: 'ambiguous', code: 'receipt-reconciliation-pending', operationId, digest: checked.digest, delivery});
        }

        if (response.status === 401) {
            const code = safeCode(body?.error?.code, 'publication-unauthenticated');
            recordDeliveryEvidence(operationId, checked.digest, deliveryMeta,
                code === 'outside-validity' ? 'refused-outside-validity'
                    : code === 'untrusted-envelope' ? 'refused-untrusted-envelope'
                        : 'refused');
            return freeze({
                code,
                delivery,
                digest           : checked.digest,
                httpStatus       : 401,
                operationId,
                retryableDelivery: code === 'outside-validity' || code === 'untrusted-envelope',
                state            : 'refused'
            });
        }

        if (response.status === 409) {
            recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'conflict');
            return freeze({
                code      : safeCode(body?.code ?? body?.error?.code, 'publication-conflict'),
                delivery,
                digest    : checked.digest,
                httpStatus: 409,
                operationId,
                state     : 'conflict'
            });
        }

        if (response.status === 400 || response.status === 413 || response.status === 415) {
            recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'refused');
            return freeze({
                code      : safeCode(body?.code ?? body?.error?.code, 'publication-refused'),
                delivery,
                digest    : checked.digest,
                httpStatus: response.status,
                operationId,
                state     : 'refused'
            });
        }

        recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'ambiguous');
        const settled = await reconcileDispatched(operationId, lineage, checked.digest, delivery, 'acknowledgement-lost', 'ambiguous');
        if (settled.state === 'accepted') {
            recordDeliveryEvidence(operationId, checked.digest, deliveryMeta, 'accepted');
        }
        return settled;
    }

    return Object.freeze({
        /**
         * @summary Issues one retained operation for the first time, or reconciles read-only if already dispatched.
         * Never auto-replays when an already-dispatched operation has an absent receipt.
         * @param {Object} request
         * @returns {Promise<Readonly<Object>>}
         */
        issue(request) {
            return signAndDeliver(request, false);
        },

        /**
         * @summary Re-signs and redelivers an already-dispatched operation after delivery expiry or key rotation.
         * Preserves exact retained logical bytes (`operationId`, `canonicalOperation`, `digest`), changes
         * delivery identity only, reconciles before re-signing, and refuses absent-receipt replay.
         * @param {Object} request
         * @returns {Promise<Readonly<Object>>}
         */
        redeliver(request) {
            return signAndDeliver(request, true);
        },

        /**
         * @summary Read-only reconciliation of a retained operation through the qualified MC read.
         * Never signs, transmits, or creates a new logical operation.
         * @param {Object} request
         * @returns {Promise<Readonly<Object>>}
         */
        async reconcile(request = {}) {
            if (!hasOnlyKeys(request, RECONCILE_REQUEST_KEYS)) {
                return freeze({state: 'refused', code: 'unknown-issuance-input'});
            }
            const {operationId, expectedLineage} = request;
            if (!isIdentityPublicationIdentifier(operationId)) {
                return freeze({state: 'refused', code: 'invalid-operation-id'});
            }
            const lineage = validateExpectedLineage(expectedLineage, normalizedTarget, issuer);
            if (!lineage) {
                return freeze({state: 'refused', code: 'invalid-expected-lineage', operationId});
            }
            let retained;
            try {
                retained = journal.read(operationId);
            } catch (error) {
                return freeze({state: 'refused', code: safeCode(error?.code, 'journal-unavailable'), operationId});
            }
            if (retained.state === 'accepted') {
                return freeze({state: 'already-accepted', operationId, digest: retained.digest, receipt: retained.receipt});
            }
            if (retained.state !== 'dispatched') {
                return freeze({state: 'prepared', operationId, digest: retained.digest});
            }
            return reconcileDispatched(operationId, lineage, retained.digest, null, 'not-found', 'not-found');
        },

        /**
         * @summary Returns a secret-free status snapshot without ever exposing private key material.
         * @returns {Promise<Readonly<Object>>}
         */
        async getStatus() {
            let signer;
            try {
                const handle = await resolveSigner({issuer, operationId: null, resigning: false, target: normalizedTarget});
                const secret = CUSTODY_SECRETS.get(handle);
                signer = secret ? {
                    fingerprint: secret.fingerprint,
                    issuer     : secret.issuer,
                    kid        : secret.kid,
                    provisioned: true
                } : {code: 'invalid-signer-custody', provisioned: false};
            } catch (error) {
                signer = {code: safeCode(error?.code, 'signer-unavailable'), provisioned: false};
            }
            return freeze({
                composedFleet: true,
                endpoint     : normalizedEndpoint,
                issuer,
                signer,
                target       : normalizedTarget
            });
        }
    });
}

/**
 * @summary Builds composed Fleet's live verifier-trust reader backed by Memory Core's authenticated
 * `get_identity_publication_lineage` MCP read. Establishes one target- and viewer-bound
 * {@link IdentityPublicationClient} lazily, executes a fresh lineage read on every signing and
 * re-signing without caching trust, fails closed when plane base, class-3 plane bearer, viewer
 * identity, or consumed lineage is unavailable, and exposes `close()` for single-owner teardown.
 * @param {Object} options
 * @param {String} [options.planeBase=''] Resolved plane ingress base URL from the entrypoint.
 * @param {String[]} [options.allowPlainHttpHosts=[]] Deployment-declared confidential plain-HTTP hosts.
 * @param {Object} options.target Bound `{planeId, dataRoot}` target.
 * @param {Function} options.resolvePlaneCredential Returns the class-3 plane bearer or throws on alias.
 * @param {Function} options.resolveViewerClaim Async reader returning `{agentIdentityNodeId}`.
 * @param {Function} [options.fetchImpl=globalThis.fetch] Transport seam for isolated tests.
 * @param {Function|null} [options.createSession=null] MCP session seam for isolated tests.
 * @returns {{read: Function, close: Function}}
 */
export function createComposedVerifierTrustReader({
    planeBase             = '',
    allowPlainHttpHosts   = [],
    target,
    resolvePlaneCredential,
    resolveViewerClaim,
    fetchImpl     = globalThis.fetch,
    createSession = null
} = {}) {
    const normalizedTarget = normalizeExpectedPlaneTarget(target);
    if (!normalizedTarget) {
        throw refused('invalid-target', 'Composed verifier trust reader requires a valid plane target.');
    }
    if (typeof resolvePlaneCredential !== 'function' || typeof resolveViewerClaim !== 'function') {
        throw refused('verifier-trust-reader-required', 'Composed verifier trust reader requires plane credential and viewer resolvers.');
    }

    const
        resolvedPlaneBase  = typeof planeBase === 'string' ? planeBase.trim() : '',
        resolvedPlainHosts = Array.isArray(allowPlainHttpHosts) ? [...allowPlainHttpHosts] : [];

    let
        activeClient = null,
        activeKey    = null,
        closed       = false;

    const failClosed = (code = 'verifier-trust-unavailable') => freeze({state: 'unavailable', code});

    async function ensureClient(unavailableCode) {
        if (closed || !resolvedPlaneBase) return {client: null, error: failClosed(unavailableCode)};

        let credential;
        try {
            credential = resolvePlaneCredential();
        } catch {
            return {client: null, error: failClosed(unavailableCode)};
        }
        if (typeof credential !== 'string' || !credential || credential.trim() !== credential) {
            return {client: null, error: failClosed(unavailableCode)};
        }

        let viewer;
        try {
            viewer = await resolveViewerClaim();
        } catch {
            return {client: null, error: failClosed(unavailableCode)};
        }
        if (closed) return {client: null, error: failClosed(unavailableCode)};

        const expectedIdentity = typeof viewer?.agentIdentityNodeId === 'string' ? viewer.agentIdentityNodeId.trim() : '';
        if (!expectedIdentity) return {client: null, error: failClosed(unavailableCode)};

        const
            mcBaseUrl = `${resolvedPlaneBase.replace(/\/+$/, '')}/mc/mcp`,
            key       = `${mcBaseUrl}\0${credential}\0${expectedIdentity}`;

        let client = activeClient;
        if (!client || activeKey !== key) {
            const stale = client;
            activeClient = null;
            activeKey    = null;
            await stale?.close?.().catch(() => {});
            if (closed) return {client: null, error: failClosed(unavailableCode)};
            try {
                client = createIdentityPublicationClient({
                    allowPlainHttpHosts: resolvedPlainHosts,
                    baseUrl            : mcBaseUrl,
                    createSession,
                    credential,
                    expectedIdentity,
                    expectedTarget     : normalizedTarget,
                    fetchImpl
                });
            } catch {
                return {client: null, error: failClosed(unavailableCode)};
            }
            const previous = activeClient;
            activeClient = client;
            activeKey    = key;
            if (previous && previous !== client) {
                previous.close().catch(() => {});
            }
        }
        return {client, error: null};
    }

    async function runClientRead(unavailableCode, invoke) {
        const {client, error} = await ensureClient(unavailableCode);
        if (!client) return error;
        const result = await invoke(client);
        if (closed) {
            await client.close().catch(() => {});
            return failClosed(unavailableCode);
        }
        return result;
    }

    const
        read                       = () => runClientRead('verifier-trust-unavailable', client => client.readLineage()),
        readSnapshot               = () => runClientRead('family-source-unavailable', client => client.readSnapshot()),
        readPublicationObservation = options => runClientRead('publication-observation-unavailable', client => client.readPublicationObservation(options));

    async function close() {
        closed = true;
        const closing = activeClient;
        activeClient = null;
        activeKey    = null;
        await closing?.close?.();
    }

    return Object.freeze({close, read, readPublicationObservation, readSnapshot});
}
