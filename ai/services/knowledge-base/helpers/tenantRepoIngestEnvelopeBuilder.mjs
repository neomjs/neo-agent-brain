import {createHash} from 'node:crypto';
import fs           from 'fs-extra';

import GitMirror                    from './gitMirror.mjs';
import ExtractorCatalogue           from '../source/ExtractorCatalogue.mjs';
import {isDurableFenceRow}          from './embedFailureClassification.mjs';
import {collectProfileExtractorIds, createExtractionProfileIdentity, normalizeExtractionProfile, synthesizeCompatibilityExtractionProfile}
                                    from './extractionProfileContract.mjs';
import {runExtractionProfile}       from './extractionProfileRunner.mjs';
import {createRepositoryRevisionReader}
                                    from './repositoryRevisionReader.mjs';
import {deriveTenantRepoMirrorPath, normalizeRepoSlug, redactTenantRepoSecrets}
                                    from './tenantRepoAccessContract.mjs';

/**
 * @summary Builds `KnowledgeBaseIngestionService.ingestSourceFiles()` envelopes from tenant Git mirrors.
 *
 * `TenantRepoIngestEnvelopeBuilder` is the adapter between the low-level
 * persistent mirror primitive and the tenant KB ingestion payload contract.
 * Linear history advances emit bounded raw-file deltas plus tombstones; bootstrap,
 * missing-baseline, and force-push cases fall back to a full manifest-carrying
 * snapshot so the ingestion service can reconcile the claimed live path set without
 * relying on a stale revision boundary.
 *
 * @see https://github.com/neomjs/neo/issues/11789
 * @see https://github.com/neomjs/neo/issues/16045
 * @see ai/services/knowledge-base/KnowledgeBaseIngestionService.mjs
 */

/**
 * @summary Creates a stable envelope-builder error.
 * @param {String} code Stable `KB_INGEST_ENVELOPE_*` error code.
 * @param {String} message Human-readable message.
 * @param {Object} details={}
 * @returns {Error}
 * @private
 */
function createIngestEnvelopeError(code, message, details = {}) {
    const error = new Error(redactTenantRepoSecrets(message, details));

    error.code = code;

    if (details.stdout) {
        error.stdout = redactTenantRepoSecrets(details.stdout, details);
    }

    if (details.stderr) {
        error.stderr = redactTenantRepoSecrets(details.stderr, details);
    }

    if (details.exitCode !== undefined) {
        error.exitCode = details.exitCode;
    }

    if (details.cause) {
        error.cause = details.cause;
    }

    return error;
}

export const MATERIALIZATION_ATTEMPT_ID_PATTERN = /^[a-f0-9]{32}$/u;
export const MATERIALIZATION_DIGEST_PATTERN     = /^[a-f0-9]{64}$/u;
export const EXTRACTION_IDENTITY_PATTERN        = /^[a-f0-9]{64}$/u;

const isPlainObject     = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isPositiveSafeInt = value => Number.isSafeInteger(value) && value > 0;
const isNonEmptyString  = value => typeof value === 'string' && value.length > 0;
const trimString        = value => typeof value === 'string' ? value.trim() : '';
const arePathsSubsetOf  = (paths, physicalPaths) => {
    const allowed = new Set(physicalPaths);
    return paths.every(sourcePath => allowed.has(sourcePath));
};

/**
 * @summary Converts a manifest path array into a stable unique string set.
 * @param {*} pathsAfterPush Raw manifest path list.
 * @returns {Array<String>|null}
 */
export function normalizeManifestPaths(pathsAfterPush) {
    return Array.isArray(pathsAfterPush) ? [...new Set(pathsAfterPush.filter(isNonEmptyString))].sort() : null;
}

/**
 * @summary Validates a strict `yieldedSourcePaths` array + 64-hex `extractionIdentity` pair.
 * @param {Object} source Candidate authority carrier.
 * @param {Function} [normalizePaths=normalizeManifestPaths] Path-set normalizer.
 * @returns {{yieldedSourcePaths: Array<String>, extractionIdentity: String}|null}
 */
export function normalizeExtractionIdentityAndYield(source, normalizePaths = normalizeManifestPaths) {
    const
        rawPaths           = source?.yieldedSourcePaths,
        yieldedSourcePaths = Array.isArray(rawPaths) && rawPaths.every(isNonEmptyString)
            ? normalizePaths(rawPaths)
            : null,
        extractionIdentity = trimString(source?.extractionIdentity);

    return yieldedSourcePaths && EXTRACTION_IDENTITY_PATTERN.test(extractionIdentity)
        ? {yieldedSourcePaths, extractionIdentity}
        : null;
}

/**
 * @summary Classifies receipt reuse separately from extraction-snapshot advancement.
 *
 * A clean yielded retry may borrow matching prior proof so crash/checkpoint recovery remains
 * idempotent, but may NOT publish a new extraction snapshot because yielded work is incomplete.
 * Durable-fence-only work is complete only when it did not yield. Keeping both predicates in one
 * classifier makes that single intentional truth-table difference visible and prevents either
 * consumer from redefining the other's contract.
 *
 * @param {Object} summary Ingestion result with `errors` and optional `yielded`.
 * @returns {Object}
 */
export function classifyManifestProofCompatibility(summary = {}) {
    const
        errors                    = Array.isArray(summary.errors) ? summary.errors : [],
        durableFenceOnly          = errors.length > 0 && errors.every(isDurableFenceRow),
        receiptErrorsComplete     = errors.length === 0 || durableFenceOnly,
        receiptReuseCompatible    = errors.length === 0 || (durableFenceOnly && summary.yielded !== true),
        snapshotAdvanceCompatible = receiptErrorsComplete && summary.yielded !== true;

    return Object.freeze({durableFenceOnly, receiptErrorsComplete, receiptReuseCompatible, snapshotAdvanceCompatible});
}

/**
 * @summary Normalizes the opaque identity assigned by the pull orchestrator to one full attempt.
 * @param {*} attempt Candidate attempt.
 * @returns {{attemptId: String, ingestContractVersion: Number, tenantConfigVersion?: Number}|null}
 */
export function normalizeMaterializationAttempt(attempt) {
    if (!isPlainObject(attempt) || !MATERIALIZATION_ATTEMPT_ID_PATTERN.test(attempt.attemptId) || !isPositiveSafeInt(attempt.ingestContractVersion)) {
        return null;
    }

    return {
        attemptId            : attempt.attemptId,
        ingestContractVersion: attempt.ingestContractVersion,
        ...(isPositiveSafeInt(attempt.tenantConfigVersion) ? {tenantConfigVersion: attempt.tenantConfigVersion} : {})
    };
}

/**
 * @summary Normalizes one durable positive-effect receipt from the tenant manifest graph.
 * @param {*} receipt Candidate receipt.
 * @returns {{attemptId: String, ingestContractVersion: Number, tenantConfigVersion?: Number, envelopeDigest: String, recordedAt: Number}|null}
 */
export function normalizeMaterializationReceipt(receipt) {
    const attempt = normalizeMaterializationAttempt(receipt);

    return attempt && MATERIALIZATION_DIGEST_PATTERN.test(receipt.envelopeDigest) && isPositiveSafeInt(receipt.recordedAt)
        ? {...attempt, envelopeDigest: receipt.envelopeDigest, recordedAt: receipt.recordedAt}
        : null;
}

/**
 * @summary Normalizes one complete extraction-snapshot replacement candidate.
 * @param {*} candidate Candidate `{yieldedSourcePaths, extractionIdentity, proof}` value.
 * @returns {{yieldedSourcePaths: Array<String>, extractionIdentity: String, proof: Object}|null}
 */
export function normalizeExtractionSnapshotCandidate(candidate) {
    if (!isPlainObject(candidate)) return null;

    const authority = normalizeExtractionIdentityAndYield(candidate),
          proof     = normalizeMaterializationReceipt(candidate.proof);

    return authority && proof ? {...authority, proof} : null;
}

/**
 * @summary Normalizes one durable proof-bound extraction snapshot.
 * @param {*} snapshot Candidate persisted snapshot.
 * @returns {{yieldedSourcePaths: Array<String>, extractionIdentity: String, proof: Object, updatedAt: Number}|null}
 */
export function normalizeExtractionSnapshot(snapshot) {
    const candidate = normalizeExtractionSnapshotCandidate(snapshot);

    return candidate && isPositiveSafeInt(snapshot.updatedAt) ? {...candidate, updatedAt: snapshot.updatedAt} : null;
}

/**
 * @summary Normalizes a caller-provided manifest snapshot into deterministic repo/path-set form.
 * @param {Object} [options={}]
 * @returns {{repoSlug: String, pathsAfterPush: Array<String>, extractionCandidate?: Object}|null}
 */
export function normalizeManifestSnapshot({manifestSnapshot, tenantContext, summary, onError} = {}) {
    if (!manifestSnapshot) return null;

    const reportError    = onError || (error => summary?.errors.push(error)),
          pathsAfterPush = normalizeManifestPaths(manifestSnapshot.pathsAfterPush);

    if (!pathsAfterPush) {
        reportError({code: 'KB_MANIFEST_INVALID', message: '`manifestSnapshot.pathsAfterPush` must be an array.'});
        return null;
    }

    const declaresYieldSet = Object.hasOwn(manifestSnapshot, 'yieldedSourcePaths'),
          declaresIdentity = Object.hasOwn(manifestSnapshot, 'extractionIdentity');
    let   extractionCandidate;

    if (declaresYieldSet || declaresIdentity) {
        const authority = declaresYieldSet && declaresIdentity
            ? normalizeExtractionIdentityAndYield(manifestSnapshot)
            : null;

        if (!authority || !arePathsSubsetOf(authority.yieldedSourcePaths, pathsAfterPush)) {
            reportError({
                code   : 'KB_MANIFEST_EXTRACTION_SNAPSHOT_INVALID',
                message: 'Manifest extraction authority requires a valid identity and yielded paths within the physical manifest.'
            });
        } else {
            extractionCandidate = authority;
        }
    }

    return {
        repoSlug: manifestSnapshot.repoSlug || tenantContext.repoSlug,
        pathsAfterPush,
        ...(extractionCandidate ? {extractionCandidate} : {})
    };
}

/**
 * @summary Creates the bounded identity digest for one manifest-bearing pull materialization.
 *
 * The Git head binds source bytes while the manifest and parser bindings distinguish
 * the corpus/parser shape being materialized. The digest intentionally excludes
 * credential and filesystem data so it is safe to persist in the shared manifest graph.
 *
 * @param {Object} envelope Manifest-bearing tenant-repo ingestion envelope.
 * @returns {String} Lowercase SHA-256 digest.
 */
export function createTenantRepoMaterializationDigest({
    repoSlug,
    headRevision,
    extractionIdentity,
    manifestSnapshot,
    files = []
} = {}) {
    const
        normalizedRepoSlug         = normalizeRepoSlug(manifestSnapshot?.repoSlug || repoSlug),
        normalizedHead             = trimString(headRevision),
        envelopeExtractionIdentity = trimString(extractionIdentity),
        manifestExtractionIdentity = trimString(manifestSnapshot?.extractionIdentity),
        pathsAfterPush             = normalizeManifestPaths(manifestSnapshot?.pathsAfterPush);

    if (!normalizedHead) {
        throw createIngestEnvelopeError('KB_INGEST_ENVELOPE_REF_NOT_FOUND', 'Tenant repo materialization identity requires a head revision');
    }

    if (!pathsAfterPush) {
        throw createIngestEnvelopeError('KB_INGEST_ENVELOPE_MANIFEST_INVALID', 'Tenant repo materialization identity requires manifestSnapshot.pathsAfterPush');
    }

    if (envelopeExtractionIdentity && manifestExtractionIdentity && envelopeExtractionIdentity !== manifestExtractionIdentity) {
        throw createIngestEnvelopeError('KB_INGEST_ENVELOPE_EXTRACTION_IDENTITY_MISMATCH', 'Tenant repo manifest extraction identity does not match the envelope identity');
    }

    const normalizedExtractionIdentity = envelopeExtractionIdentity || manifestExtractionIdentity;

    if (!EXTRACTION_IDENTITY_PATTERN.test(normalizedExtractionIdentity)) {
        throw createIngestEnvelopeError('KB_INGEST_ENVELOPE_EXTRACTION_IDENTITY_INVALID', 'Tenant repo materialization identity requires a server-owned extraction identity');
    }

    const
        explicitYieldSet = Object.hasOwn(manifestSnapshot, 'yieldedSourcePaths'),
        fileList         = Array.isArray(files) ? files : [];

    if (explicitYieldSet && (!Array.isArray(manifestSnapshot.yieldedSourcePaths) || !manifestSnapshot.yieldedSourcePaths.every(isNonEmptyString))) {
        throw createIngestEnvelopeError('KB_INGEST_ENVELOPE_MANIFEST_INVALID', 'Tenant repo yielded source paths must be non-empty strings');
    }

    const
        yieldedSourcePaths = explicitYieldSet
            ? normalizeManifestPaths(manifestSnapshot.yieldedSourcePaths)
            : normalizeManifestPaths(fileList.map(file => file?.sourcePath)),
        parserBindings     = fileList
            .filter(file => isNonEmptyString(file?.sourcePath))
            .map(file => ({
                sourcePath   : file.sourcePath,
                rootKind     : typeof file.rootKind === 'string' ? file.rootKind : null,
                parserId     : typeof file.parserId === 'string' ? file.parserId : null,
                parserVersion: typeof file.parserVersion === 'string' ? file.parserVersion : null
            }))
            .sort((left, right) => {
                const leftKey = JSON.stringify(left), rightKey = JSON.stringify(right);
                return leftKey === rightKey ? 0 : leftKey < rightKey ? -1 : 1;
            });

    if (!arePathsSubsetOf(yieldedSourcePaths, pathsAfterPush)) {
        throw createIngestEnvelopeError('KB_INGEST_ENVELOPE_MANIFEST_INVALID', 'Tenant repo yielded source path is outside the physical manifest');
    }

    return createHash('sha256')
        .update(JSON.stringify({
            formatVersion     : 2,
            repoSlug          : normalizedRepoSlug,
            headRevision      : normalizedHead,
            extractionIdentity: normalizedExtractionIdentity,
            pathsAfterPush,
            yieldedSourcePaths,
            parserBindings
        }))
        .digest('hex');
}

/**
 * @summary Returns the mirror path while converting contract errors into builder errors.
 * @param {Object} options
 * @returns {String}
 * @private
 */
function getMirrorPath({mirrorRoot, tenantId, repoSlug} = {}) {
    try {
        return deriveTenantRepoMirrorPath({mirrorRoot, tenantId, repoSlug});
    } catch (error) {
        throw createIngestEnvelopeError(
            'KB_INGEST_ENVELOPE_MIRROR_PATH_INVALID',
            error.message,
            {cause: error}
        );
    }
}

/**
 * @summary Resolves and validates a commit ref inside the mirror.
 * @param {Object} options
 * @returns {Promise<String|null>}
 * @private
 */
async function resolveRevision({gitMirror, identity, ref, fallbackToFull = false}) {
    if (!ref) {
        return null;
    }

    try {
        return await gitMirror.resolveHead({...identity, ref});
    } catch (error) {
        if (fallbackToFull && error.code === 'KB_GITMIRROR_REF_NOT_FOUND') {
            return null;
        }

        const code = error.code === 'KB_GITMIRROR_REF_NOT_FOUND'
            ? 'KB_INGEST_ENVELOPE_REF_NOT_FOUND'
            : error.code === 'KB_GITMIRROR_MIRROR_PATH_INVALID'
                ? 'KB_INGEST_ENVELOPE_MIRROR_INVALID'
                : 'KB_INGEST_ENVELOPE_REF_RESOLVE_FAILED';

        throw createIngestEnvelopeError(
            code,
            error.message,
            {cause: error}
        );
    }
}

/**
 * @summary Collects route-bound runner JSONL writes into the canonical ingestion file envelope.
 * @param {Object} options
 * @returns {{files: Object[], writeStream: Object}}
 * @private
 */
function createProfileWriteCollector({extractionIdentity, repoSlug, rootKind} = {}) {
    const files = [];

    return {
        files,
        writeStream: {
            write() {
                throw createIngestEnvelopeError(
                    'KB_INGEST_ENVELOPE_PROVENANCE_UNBOUND',
                    'Profile chunks must be written through a route-bound writer'
                )
            },
            forRoute({extractorId, version, options = {}} = {}) {
                return {
                    write(value) {
                        let chunk;

                        try {
                            chunk = JSON.parse(String(value).trim())
                        } catch (error) {
                            throw createIngestEnvelopeError(
                                'KB_INGEST_ENVELOPE_PROFILE_CHUNK_INVALID',
                                'Profile extractor emitted invalid JSONL',
                                {cause: error}
                            )
                        }

                        const sourcePath = chunk?.sourcePath || chunk?.source;

                        if (typeof sourcePath !== 'string' || !sourcePath) {
                            throw createIngestEnvelopeError(
                                'KB_INGEST_ENVELOPE_PROFILE_CHUNK_INVALID',
                                'Profile extractor chunks require sourcePath or source'
                            )
                        }

                        files.push({
                            sourcePath,
                            repoSlug,
                            rootKind,
                            extractionIdentity,
                            extractorId,
                            extractorVersion: version,
                            parserId        : chunk.parserId || options.parserId || extractorId,
                            parserVersion   : chunk.parserVersion || options.parserVersion || version,
                            profileChunk    : chunk
                        })
                    }
                }
            }
        }
    }
}

/**
 * @summary Creates the legacy Source hash required by built-in extractor ports before adaptation.
 * @param {Object} chunk
 * @returns {String}
 * @private
 */
function createLegacyChunkHash(chunk) {
    return createHash('sha256').update(JSON.stringify(chunk)).digest('hex')
}

/**
 * @summary Builds a profile-executed Knowledge Base ingestion envelope from a tenant Git mirror.
 * @param {Object} options
 * @param {String} options.tenantId Tenant id.
 * @param {String} options.repoSlug Clean tenant repository identity.
 * @param {String} options.mirrorRoot Root directory for tenant repo mirrors.
 * @param {String} [options.lastIngestedRev] Previously ingested commit SHA/ref.
 * @param {String} [options.newHead='HEAD'] New commit SHA/ref to ingest.
 * @param {String} [options.rootKind='external-source'] Raw-file root kind for parser metadata.
 * @param {String} [options.parserId] Optional server parser id.
 * @param {String} [options.parserVersion] Optional parser version.
 * @param {Object} [options.extractionProfile] Canonical per-repo profile; absent synthesizes the
 *     compatibility RawRepoSource/ParserSource route.
 * @param {Object} [options.extractorCatalogue] Tenant-local immutable catalogue.
 * @param {String} [options.extractionIdentity] Pre-envelope identity; must match derived input.
 * @param {Object|null} [options.hierarchyResolver] Optional identity-bearing hierarchy capability.
 * @param {Object|null} [options.parserResolver] IngestionService-owned parser capability.
 * @param {Object} [options.gitMirror=GitMirror] Injectable GitMirror implementation for tests.
 * @param {String|Object|null} [options.credentialRef] Durable credential reference for the tenant
 *     repo. Reaches the content acquisition only, on both tiers: the bulk `prefetchRevisionBlobs` and,
 *     for anything it did not localize, the per-file `show <rev>:<path>` promisor fetch. Omitted, both
 *     are anonymous — correct for a public remote, fatal for a private one.
 * @returns {Promise<Object>} The envelope. `unavailablePrefetches` is present only when a bulk
 *     prefetch was refused and the reads behind it went one round trip per blob.
 */
export async function buildIngestEnvelope({
    tenantId,
    repoSlug,
    mirrorRoot,
    lastIngestedRev,
    newHead = 'HEAD',
    rootKind = 'external-source',
    parserId,
    parserVersion,
    extractionProfile,
    extractorCatalogue = ExtractorCatalogue,
    extractionIdentity,
    hierarchyResolver = null,
    parserResolver = null,
    gitMirror = GitMirror,
    credentialRef
} = {}) {
    const identity = {
        tenantId,
        repoSlug: normalizeRepoSlug(repoSlug),
        mirrorRoot
    };
    const mirrorPath = getMirrorPath(identity);

    if (!await fs.pathExists(mirrorPath)) {
        throw createIngestEnvelopeError(
            'KB_INGEST_ENVELOPE_MIRROR_MISSING',
            'Tenant repo ingest envelope requires an existing GitMirror mirror'
        );
    }

    const profile = normalizeExtractionProfile(
        extractionProfile || synthesizeCompatibilityExtractionProfile({rootKind, parserId, parserVersion}),
        {catalogue: extractorCatalogue}
    );
    const hierarchyIdentity = hierarchyResolver?.id && hierarchyResolver?.version
        ? {id: hierarchyResolver.id, version: hierarchyResolver.version}
        : null;
    const profileDeltaSafe = collectProfileExtractorIds(profile)
        .every(extractorId => extractorCatalogue.get(extractorId).deltaSafe === true);
    const derivedExtractionIdentity = createExtractionProfileIdentity({
        profile,
        catalogue: extractorCatalogue,
        hierarchyIdentity
    });

    if (extractionIdentity && extractionIdentity !== derivedExtractionIdentity) {
        throw createIngestEnvelopeError(
            'KB_INGEST_ENVELOPE_EXTRACTION_IDENTITY_MISMATCH',
            'Pre-envelope extraction identity does not match the executable profile'
        )
    }

    const headRevision = await resolveRevision({gitMirror, identity, ref: newHead});
    const baseRevision = await resolveRevision({
        gitMirror,
        identity,
        ref           : lastIngestedRev,
        fallbackToFull: true
    });
    let fullMaterialization = !baseRevision,
        diff                = null;

    if (baseRevision) {
        const linear = await gitMirror.isAncestor({
            ...identity,
            ancestor  : baseRevision,
            descendant: headRevision
        });

        fullMaterialization = !linear;

        if (linear) {
            diff = await gitMirror.diffRevisions({
                ...identity,
                baseRevision,
                headRevision
            });

            // A linear Git history is not automatically a delta-safe extraction. Parser-backed,
            // hierarchy-aware, and arbitrary custom extractors can depend on unchanged files, so
            // their linear advance is a proof-bearing full materialization. An advance that changed
            // no file gives them nothing new to depend on, so it stays a zero-delta incremental.
            fullMaterialization = !profileDeltaSafe
                && (diff.addedOrChanged.length > 0 || diff.deleted.length > 0);
        }
    }

    const repositoryReader = createRepositoryRevisionReader({
        gitMirror,
        mirrorRoot,
        tenantId,
        repoSlug: identity.repoSlug,
        revision: headRevision,
        credentialRef
    });
    const collector = createProfileWriteCollector({
        extractionIdentity: derivedExtractionIdentity,
        repoSlug          : identity.repoSlug,
        rootKind
    });
    const changedPaths = [...new Set(diff?.addedOrChanged || [])].sort();
    let   entries, execution;

    try {
        entries   = await repositoryReader.listEntries();
        execution = await runExtractionProfile({
            profile,
            catalogue   : extractorCatalogue,
            repositoryReader,
            hierarchyResolver,
            parserResolver,
            changedPaths: fullMaterialization ? undefined : changedPaths,
            writeStream : collector.writeStream,
            createHashFn: createLegacyChunkHash
        })
    } finally {
        await repositoryReader.close()
    }
    const envelope = {
        tenantId                 : identity.tenantId,
        repoSlug                 : identity.repoSlug,
        files                    : collector.files,
        headRevision,
        extractionIdentity       : derivedExtractionIdentity,
        admissionAvailable       : execution.admissionAvailable !== false,
        admissionUnavailablePaths: execution.admissionUnavailablePaths || []
    };

    // Neither an extractor nor the hierarchy resolver looks at a prefetch outcome, so the envelope
    // is where a refused one reaches the run.
    if (repositoryReader.unavailablePrefetches.length) {
        envelope.unavailablePrefetches = repositoryReader.unavailablePrefetches
    }

    if (fullMaterialization) {
        envelope.manifestSnapshot = {
            repoSlug      : identity.repoSlug,
            pathsAfterPush: entries.map(entry => entry.sourcePath),
            ...(execution.admissionAvailable !== false ? {
                yieldedSourcePaths: execution.yieldedSourcePaths
            } : {}),
            extractionIdentity: derivedExtractionIdentity
        }
    } else {
        const
            yielded              = new Set(execution.yieldedSourcePaths),
            unavailableAdmission = new Set(execution.admissionUnavailablePaths || []),
            stoppedYielding      = changedPaths
                .filter(sourcePath => !yielded.has(sourcePath) && !unavailableAdmission.has(sourcePath));

        envelope.deleted = [...new Set([...(diff?.deleted || []), ...stoppedYielding])]
            .sort()
            .map(sourcePath => ({sourcePath, repoSlug: identity.repoSlug}));
    }

    // `baseRevision` is deliberately NOT forwarded. The authoritative delta travels in `deleted`;
    // forwarding the base would ask IngestionService to derive the same set through a resolver with
    // no production implementation.
    return envelope
}

const TenantRepoIngestEnvelopeBuilder = {
    buildIngestEnvelope,
    createTenantRepoMaterializationDigest
};

export default TenantRepoIngestEnvelopeBuilder;
