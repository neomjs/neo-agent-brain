#!/usr/bin/env node
import {execFile}   from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs      from 'node:fs/promises';
import path         from 'node:path';
import {promisify}  from 'node:util';

import {
    ACTIVATION_DECISION,
    authorizeActivation,
    parseInstant,
    REFUSAL_REASON,
    RESTORABLE_VERDICT
} from '../../services/shared/activationReceipt.mjs';
import {writeFileAtomic}        from '../../services/shared/atomicFileWrite.mjs';
import {stringifyCanonicalJson} from '../../services/shared/canonicalJson.mjs';
import {isEntryModule}          from '../../services/shared/isEntryModule.mjs';

/**
 * @module ai/scripts/maintenance/activationGate
 * @summary Host-side enforcement kernel for plane container mutations: observes the target's
 * resolved container configuration via `docker inspect`, persists and validates pre-mutation
 * activation receipts through {@link authorizeActivation}, and verifies post-mutation container
 * recreation against the pinned Compose contract so a rebuild-without-recreate third state fails
 * closed before delivery receipt emission.
 *
 * This module deliberately carries no Neo or AiConfig bootstrap. Like
 * `materializeDeploymentPrescriptions.mjs` and `migrateDeployment.mjs`, it runs on the deployment
 * host while the plane's own configuration may be under repair.
 *
 * ## Enforced invariant and explicit boundaries
 *
 * - **Two states, never three.** Pre-mutation authorization returns `authorize` or `refuse` via
 *   `authorizeActivation` and exits non-zero on every refusal; there is no warn-and-proceed mode.
 * - **Container-config binding via `docker inspect`.** `computeContainerConfigDigest` hashes the
 *   container's resolved runtime contract (`com.docker.compose.config-hash`, `Entrypoint`, `Cmd`,
 *   canonical `Env` digest, and `Healthcheck`) and deliberately excludes image digests, OCI
 *   revision labels, and host checkout paths — all three of which read current while a container
 *   created before the edit still runs the stale contract.
 * - **Scope boundary:** downstream lineage truth does not reach the survivability preflight, and
 *   partial-unavailable backup states remain restorable under the backup-probe contract. This gate
 *   enforces where mutation authority lives without expanding backup-restorability criteria.
 *
 * @see ai/services/shared/activationReceipt.mjs
 * @see ai/scripts/maintenance/redeployPreflight.mjs
 * @see ai/examples/cloud-deployment/deploy-pipeline.sh
 */

const execFileAsync = promisify(execFile);

/**
 * Schema version stamped onto durable activation receipt files.
 * @type {Number}
 */
export const ACTIVATION_RECEIPT_SCHEMA_VERSION = 1;

/**
 * Default maximum age (15 minutes) for a pre-mutation activation receipt.
 * @type {Number}
 */
export const DEFAULT_MAX_RECEIPT_AGE_MS = 15 * 60 * 1000;

/**
 * Distinct failure codes for post-mutation container-contract verification.
 * @type {Object}
 */
export const POST_ACTIVATION_REFUSAL_REASON = Object.freeze({
    composeConfigUnreadable: 'compose-config-unreadable',
    configHashDrift        : 'config-hash-drift',
    containerInspectFailed : 'container-inspect-failed',
    containerNotRunning    : 'container-not-running',
    imageDrift             : 'image-drift',
    imageInspectFailed     : 'image-inspect-failed',
    missingExpectedServices: 'missing-expected-services',
    noReceipt              : 'no-receipt',
    receiptNotAuthorized   : 'receipt-not-authorized'
});

/**
 * @summary Returns true when a `docker inspect` container record is a Compose one-off (`docker compose run`) container.
 * @param {Object|null|undefined} container Single `docker inspect` container object.
 * @returns {Boolean}
 */
export function isOneOffComposeContainer(container) {
    const value = container?.Config?.Labels?.['com.docker.compose.oneoff'];

    return typeof value === 'string' && value.trim().toLowerCase() === 'true'
}

/**
 * @summary Normalizes a Docker container `Config.Healthcheck` object into a plain JSON record.
 * @param {Object|null|undefined} healthcheck Raw Docker `Config.Healthcheck`.
 * @returns {Object|null}
 */
function normalizeHealthcheck(healthcheck) {
    if (!healthcheck || typeof healthcheck !== 'object') {
        return null
    }

    return {
        interval     : Number.isFinite(healthcheck.Interval)      ? healthcheck.Interval      : null,
        retries      : Number.isFinite(healthcheck.Retries)       ? healthcheck.Retries       : null,
        startInterval: Number.isFinite(healthcheck.StartInterval) ? healthcheck.StartInterval : null,
        startPeriod  : Number.isFinite(healthcheck.StartPeriod)   ? healthcheck.StartPeriod   : null,
        test         : Array.isArray(healthcheck.Test)            ? [...healthcheck.Test]     : null,
        timeout      : Number.isFinite(healthcheck.Timeout)       ? healthcheck.Timeout       : null
    }
}

/**
 * @summary Hashes sorted `Config.Env` entries into a SHA-256 digest without exposing secret values.
 * @param {String[]|null|undefined} envList Container `Config.Env` list.
 * @returns {String} `sha256:<hex>` digest over canonical sorted environment entries.
 */
function digestContainerEnv(envList) {
    const normalized = Array.isArray(envList)
        ? envList.filter(entry => typeof entry === 'string').sort()
        : [];

    return `sha256:${createHash('sha256').update(stringifyCanonicalJson(normalized)).digest('hex')}`
}

/**
 * @summary Extracts the resolved runtime contract from one `docker inspect` container object.
 *
 * Deliberately excludes `.Image`, OCI revision labels, and host checkout paths so image-only
 * rebuilds cannot satisfy container-config binding when a container was not recreated.
 *
 * @param {Object} container Single `docker inspect` entry.
 * @returns {Object} Canonical plain-JSON container contract summary.
 */
export function extractResolvedContainerContract(container) {
    const config = container?.Config && typeof container.Config === 'object' ? container.Config : {},
          labels = config.Labels && typeof config.Labels === 'object' ? config.Labels : {},
          name   = typeof container?.Name === 'string' ? container.Name.replace(/^\//, '') : '';

    return {
        cmd              : Array.isArray(config.Cmd) ? [...config.Cmd] : null,
        composeConfigHash: typeof labels['com.docker.compose.config-hash'] === 'string'
            ? labels['com.docker.compose.config-hash']
            : null,
        entrypoint : Array.isArray(config.Entrypoint) ? [...config.Entrypoint] : null,
        envDigest  : digestContainerEnv(config.Env),
        healthcheck: normalizeHealthcheck(config.Healthcheck),
        name,
        service    : typeof labels['com.docker.compose.service'] === 'string' && labels['com.docker.compose.service'].length > 0
            ? labels['com.docker.compose.service']
            : name
    }
}

/**
 * @summary Computes the deterministic SHA-256 digest over a Compose project's resolved container configs.
 * @param {Object[]} inspectedContainers Array of `docker inspect` container objects.
 * @param {Object}   [options]
 * @param {String}   [options.composeProject=''] Compose project identity bound into the digest.
 * @returns {String} `sha256:<64-hex>` resolved container-config digest.
 */
export function computeContainerConfigDigest(inspectedContainers, {composeProject = ''} = {}) {
    if (!Array.isArray(inspectedContainers)) {
        throw new TypeError('computeContainerConfigDigest requires an array of inspected containers')
    }

    const containers = inspectedContainers
        .map(extractResolvedContainerContract)
        .sort((a, b) => a.service.localeCompare(b.service) || a.name.localeCompare(b.name));

    const payload = stringifyCanonicalJson({
        composeProject: String(composeProject ?? ''),
        containers
    });

    return `sha256:${createHash('sha256').update(payload).digest('hex')}`
}

/**
 * @summary Splits a colon-delimited `COMPOSE_FILE` string into ordered, non-empty file paths.
 * @param {String} rawValue Colon-delimited compose file list.
 * @returns {String[]} Ordered file paths.
 */
export function parseComposeFileList(rawValue) {
    return String(rawValue ?? '')
        .split(':')
        .map(entry => entry.trim())
        .filter(Boolean)
}

/**
 * @summary Parses `docker compose config --hash="*"` stdout into a `{service: hash}` map.
 * @param {String} stdout Raw stdout from `docker compose config --hash="*"`.
 * @returns {Object<String, String>} Sorted service-to-hash map.
 */
export function parseComposeConfigHashes(stdout) {
    const entries = [];

    for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();

        if (!line) continue;

        const match = line.match(/^([A-Za-z0-9._-]+)\s+([0-9a-f]{64})$/i);

        if (!match) {
            throw new Error(`Unparseable docker compose config --hash line: ${line}`)
        }

        entries.push([match[1], match[2].toLowerCase()])
    }

    entries.sort(([a], [b]) => a.localeCompare(b));
    return Object.fromEntries(entries)
}

/**
 * @summary Queries all containers belonging to a Compose project via read-only `docker ps` + `docker inspect`.
 * @param {Object}   options
 * @param {String}   options.composeProject Compose project label (`com.docker.compose.project`).
 * @param {Function} [options.execFileFn]   Injectable `(file, args, opts) => Promise<{stdout, stderr}>`.
 * @returns {Promise<Object[]>} Parsed `docker inspect` container records.
 */
export async function inspectProjectContainers({composeProject, execFileFn = execFileAsync} = {}) {
    if (typeof composeProject !== 'string' || composeProject.trim().length === 0) {
        throw new Error('composeProject is required to inspect container configuration')
    }

    const psResult = await execFileFn('docker', [
        'ps', '-a', '-q',
        '--filter', `label=com.docker.compose.project=${composeProject}`
    ], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024});

    const ids = String(psResult?.stdout ?? '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    if (ids.length === 0) {
        return []
    }

    const inspectResult = await execFileFn('docker', ['inspect', ...ids], {
        encoding : 'utf8',
        maxBuffer: 32 * 1024 * 1024
    });

    const parsed = JSON.parse(String(inspectResult?.stdout ?? ''));

    if (!Array.isArray(parsed)) {
        throw new Error('docker inspect did not return a JSON array')
    }

    return parsed.filter(container => !isOneOffComposeContainer(container))
}

/**
 * @summary Resolves the current local image ID (`sha256:...`) for each unique image reference via `docker image inspect`.
 * @param {Object}   options
 * @param {String[]} options.imageRefs Non-empty image references (`container.Config.Image`).
 * @param {Function} [options.execFileFn] Injectable `(file, args, opts) => Promise<{stdout, stderr}>`.
 * @returns {Promise<Object<String, String>>} Map of image reference to current immutable image ID.
 */
export async function observeCurrentImageIds({imageRefs, execFileFn = execFileAsync} = {}) {
    const uniqueRefs = [...new Set(
        (Array.isArray(imageRefs) ? imageRefs : [])
            .map(ref => typeof ref === 'string' ? ref.trim() : '')
            .filter(Boolean)
    )];

    if (uniqueRefs.length === 0) {
        return {}
    }

    const inspectResult = await execFileFn('docker', ['image', 'inspect', ...uniqueRefs], {
        encoding : 'utf8',
        maxBuffer: 16 * 1024 * 1024
    });

    const parsed = JSON.parse(String(inspectResult?.stdout ?? ''));

    if (!Array.isArray(parsed) || parsed.length !== uniqueRefs.length) {
        throw new Error(`docker image inspect returned ${Array.isArray(parsed) ? parsed.length : 'non-array'} entries for ${uniqueRefs.length} image ref(s)`)
    }

    const byRef = {};

    for (let i = 0; i < uniqueRefs.length; i++) {
        const imageId = parsed[i]?.Id;

        if (typeof imageId !== 'string' || imageId.trim().length === 0) {
            throw new Error(`docker image inspect returned no image Id for "${uniqueRefs[i]}"`)
        }

        byRef[uniqueRefs[i]] = imageId.trim()
    }

    return byRef
}

/**
 * @summary Observes a Compose project's live container-config digest via `docker inspect`.
 * @param {Object}   options
 * @param {String}   options.composeProject Compose project identity.
 * @param {Function} [options.execFileFn]   Injectable command runner.
 * @returns {Promise<{digest: String, containerCount: Number, services: String[]}>}
 */
export async function observeTargetConfigDigest({composeProject, execFileFn = execFileAsync} = {}) {
    const inspected = await inspectProjectContainers({composeProject, execFileFn}),
          digest    = computeContainerConfigDigest(inspected, {composeProject}),
          services  = inspected
              .map(container => extractResolvedContainerContract(container).service)
              .filter(Boolean)
              .sort();

    return {
        containerCount: inspected.length,
        digest,
        services
    }
}

/**
 * @summary Reads expected per-service Compose config hashes from the pinned Compose file set.
 * @param {Object}   options
 * @param {String[]} options.composeFiles Ordered Compose files.
 * @param {String}   options.composeProject Compose project name.
 * @param {String}   [options.envFile] Optional `--env-file` path.
 * @param {String[]} [options.profiles=[]] Optional Compose profiles.
 * @param {Function} [options.execFileFn] Injectable command runner.
 * @returns {Promise<Object<String, String>>} Map of service name to expected SHA-256 config hash.
 */
export async function observeExpectedComposeConfigHashes({
    composeFiles,
    composeProject,
    envFile,
    profiles   = [],
    execFileFn = execFileAsync
} = {}) {
    if (!Array.isArray(composeFiles) || composeFiles.length === 0) {
        throw new Error('composeFiles must contain at least one Compose file')
    }

    if (typeof composeProject !== 'string' || composeProject.trim().length === 0) {
        throw new Error('composeProject is required to evaluate Compose config hashes')
    }

    const args = ['compose'];

    if (typeof envFile === 'string' && envFile.length > 0) {
        args.push('--env-file', envFile)
    }

    for (const file of composeFiles) {
        args.push('-f', file)
    }

    args.push('-p', composeProject);

    for (const profile of profiles) {
        args.push('--profile', profile)
    }

    args.push('config', '--hash=*');

    const result = await execFileFn('docker', args, {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024}),
          hashes = parseComposeConfigHashes(result?.stdout);

    if (Object.keys(hashes).length === 0) {
        throw new Error('docker compose config --hash=* returned zero services')
    }

    return hashes
}

/**
 * @summary Atomically persists a durable activation receipt JSON file with owner-only permissions.
 * @param {Object} options
 * @param {String} options.receiptPath Destination file path.
 * @param {Object} options.receipt Activation receipt payload.
 * @param {Object} [options.fsModule] Filesystem module for directory creation.
 * @returns {Promise<Object>} Persisted envelope.
 */
export async function writeDurableActivationReceipt({receiptPath, receipt, fsModule = fs} = {}) {
    if (typeof receiptPath !== 'string' || receiptPath.trim().length === 0) {
        throw new Error('receiptPath is required to persist an activation receipt')
    }

    await fsModule.mkdir(path.dirname(receiptPath), {recursive: true});

    const envelope = {
        schemaVersion: ACTIVATION_RECEIPT_SCHEMA_VERSION,
        ...receipt
    };

    await writeFileAtomic(receiptPath, `${JSON.stringify(envelope, null, 2)}\n`, {mode: 0o600});
    return envelope
}

/**
 * @summary Reads and parses a durable activation receipt from disk without failing open.
 * @param {Object} options
 * @param {String} options.receiptPath Receipt file path.
 * @param {Object} [options.fsModule] Injectable fs/promises module.
 * @returns {Promise<{present: Boolean, malformed: Boolean, receipt: Object|null}>}
 */
export async function readDurableActivationReceipt({receiptPath, fsModule = fs} = {}) {
    if (typeof receiptPath !== 'string' || receiptPath.trim().length === 0) {
        return {malformed: false, present: false, receipt: null}
    }

    let raw;

    try {
        raw = await fsModule.readFile(receiptPath, 'utf8')
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return {malformed: false, present: false, receipt: null}
        }
        return {malformed: true, present: true, receipt: null}
    }

    try {
        const parsed = JSON.parse(raw);

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {malformed: true, present: true, receipt: null}
        }

        return {malformed: false, present: true, receipt: parsed}
    } catch {
        return {malformed: true, present: true, receipt: null}
    }
}

/**
 * @summary Enforces the pre-mutation activation kernel gate against a durable activation receipt
 * and live `docker inspect` target-config observation.
 *
 * Returns strictly `authorize` or `refuse`. On `authorize`, atomically writes the authorized
 * receipt carrying `firstMutationAt` and `runId` before any container mutation starts.
 *
 * @param {Object}      options
 * @param {String}      options.receiptPath Input durable preflight activation receipt path.
 * @param {String}      [options.outputReceiptPath] Destination for the authorized receipt (defaults to `receiptPath`).
 * @param {String}      options.selectedStageReceiptId Stage receipt id bound by selection.
 * @param {String}      options.composeProject Compose project identity.
 * @param {String|null} [options.runId=null] Deployment run UUID.
 * @param {String}      [options.now] ISO-8601 instant for freshness evaluation.
 * @param {Number}      [options.maxReceiptAgeMs=DEFAULT_MAX_RECEIPT_AGE_MS] Maximum allowed receipt age.
 * @param {String|null} [options.firstMutationAt=null] Explicit prior mutation instant if already recorded.
 * @param {Function}    [options.execFileFn] Injectable command runner for `docker inspect`.
 * @param {Object}      [options.fsModule] Injectable fs/promises module.
 * @returns {Promise<Object>} `{decision, reason, receiptAgeMs, ...}`
 */
export async function authorizeDurableActivation({
    receiptPath,
    outputReceiptPath,
    selectedStageReceiptId,
    composeProject,
    runId           = null,
    now             = new Date().toISOString(),
    maxReceiptAgeMs = DEFAULT_MAX_RECEIPT_AGE_MS,
    firstMutationAt = null,
    execFileFn      = execFileAsync,
    fsModule        = fs
} = {}) {
    const loaded = await readDurableActivationReceipt({receiptPath, fsModule});

    if (!loaded.present) {
        return {decision: ACTIVATION_DECISION.refuse, reason: REFUSAL_REASON.noReceipt, receiptAgeMs: null}
    }

    if (loaded.malformed) {
        return {decision: ACTIVATION_DECISION.refuse, reason: REFUSAL_REASON.receiptMalformed, receiptAgeMs: null}
    }

    let observed;

    try {
        observed = await observeTargetConfigDigest({composeProject, execFileFn})
    } catch (error) {
        return {
            decision    : ACTIVATION_DECISION.refuse,
            error       : error.message,
            reason      : REFUSAL_REASON.targetBindingMismatch,
            receiptAgeMs: null
        }
    }

    const effectiveFirstMutationAt = firstMutationAt ?? loaded.receipt.firstMutationAt ?? null,
          verdict                  = authorizeActivation({
              firstMutationAt           : effectiveFirstMutationAt,
              maxReceiptAgeMs,
              now,
              observedTargetConfigDigest: observed.digest,
              receipt                   : loaded.receipt,
              selectedStageReceiptId
          });

    if (verdict.decision !== ACTIVATION_DECISION.authorize) {
        return {
            ...verdict,
            observedTargetConfigDigest: observed.digest
        }
    }

    const observedMs              = parseInstant(loaded.receipt.observedAt),
          nowMs                   = parseInstant(now),
          recordedFirstMutationAt = effectiveFirstMutationAt ?? new Date(Math.max(nowMs, observedMs + 1)).toISOString(),
          targetPath              = outputReceiptPath || receiptPath;

    const authorizedReceipt = await writeDurableActivationReceipt({
        fsModule,
        receipt: {
            ...loaded.receipt,
            authorizedAt              : now,
            firstMutationAt           : recordedFirstMutationAt,
            observedTargetConfigDigest: observed.digest,
            runId                     : runId ?? loaded.receipt.runId ?? null,
            status                    : 'authorized'
        },
        receiptPath: targetPath
    });

    return {
        ...verdict,
        firstMutationAt           : recordedFirstMutationAt,
        observedTargetConfigDigest: observed.digest,
        receipt                   : authorizedReceipt,
        receiptPath               : targetPath
    }
}

/**
 * @summary Verifies post-mutation that every active Compose service container was recreated to
 * match the pinned Compose config contract via `docker inspect` (closing rebuild-without-recreate).
 *
 * @param {Object}      options
 * @param {String}      options.receiptPath Authorized durable activation receipt path.
 * @param {String[]}    options.composeFiles Ordered Compose files.
 * @param {String}      options.composeProject Compose project name.
 * @param {String}      [options.envFile] Optional `--env-file` path.
 * @param {String[]}    [options.profiles=[]] Optional Compose profiles.
 * @param {String|null} [options.runId=null] Expected deployment run UUID.
 * @param {String}      [options.now] ISO-8601 verification instant.
 * @param {Function}    [options.execFileFn] Injectable command runner.
 * @param {Object}      [options.fsModule] Injectable fs/promises module.
 * @returns {Promise<Object>} `{verified: Boolean, reason: String|null, ...}`
 */
export async function verifyPostActivationContainers({
    receiptPath,
    composeFiles,
    composeProject,
    envFile,
    profiles   = [],
    runId      = null,
    now        = new Date().toISOString(),
    execFileFn = execFileAsync,
    fsModule   = fs
} = {}) {
    const loaded = await readDurableActivationReceipt({receiptPath, fsModule});

    if (!loaded.present) {
        return {reason: POST_ACTIVATION_REFUSAL_REASON.noReceipt, verified: false}
    }

    if (loaded.malformed) {
        return {reason: POST_ACTIVATION_REFUSAL_REASON.receiptNotAuthorized, verified: false}
    }

    const receipt         = loaded.receipt,
          observedMs      = parseInstant(receipt.observedAt),
          firstMutationMs = parseInstant(receipt.firstMutationAt),
          runIdMatches    = runId === null || receipt.runId === runId,
          validAuthorized = receipt.status === 'authorized'
              && receipt.preflightRestorable === true
              && receipt.verdictCode === RESTORABLE_VERDICT
              && observedMs !== null
              && firstMutationMs !== null
              && observedMs < firstMutationMs
              && runIdMatches;

    if (!validAuthorized) {
        return {reason: POST_ACTIVATION_REFUSAL_REASON.receiptNotAuthorized, verified: false}
    }

    let expectedHashes;

    try {
        expectedHashes = await observeExpectedComposeConfigHashes({
            composeFiles,
            composeProject,
            envFile,
            execFileFn,
            profiles
        })
    } catch (error) {
        return {
            error   : error.message,
            reason  : POST_ACTIVATION_REFUSAL_REASON.composeConfigUnreadable,
            verified: false
        }
    }

    let inspected;

    try {
        inspected = await inspectProjectContainers({composeProject, execFileFn})
    } catch (error) {
        return {
            error   : error.message,
            reason  : POST_ACTIVATION_REFUSAL_REASON.containerInspectFailed,
            verified: false
        }
    }

    const byService = new Map();

    for (const container of inspected) {
        const contract = extractResolvedContainerContract(container);

        if (contract.service) {
            byService.set(contract.service, {
                contract,
                imageRef      : typeof container?.Config?.Image === 'string' ? container.Config.Image.trim() : '',
                running       : container?.State?.Running === true,
                runningImageId: typeof container?.Image === 'string' ? container.Image.trim() : ''
            })
        }
    }

    const missingServices    = [],
          notRunningServices = [],
          driftedServices    = [];

    for (const [service, expectedHash] of Object.entries(expectedHashes)) {
        const observed = byService.get(service);

        if (!observed) {
            missingServices.push(service);
            continue
        }

        if (!observed.running) {
            notRunningServices.push(service);
            continue
        }

        if (observed.contract.composeConfigHash !== expectedHash) {
            driftedServices.push({
                expectedHash,
                observedHash: observed.contract.composeConfigHash,
                service
            })
        }
    }

    if (missingServices.length > 0) {
        return {
            missingServices,
            reason  : POST_ACTIVATION_REFUSAL_REASON.missingExpectedServices,
            verified: false
        }
    }

    if (notRunningServices.length > 0) {
        return {
            notRunningServices,
            reason  : POST_ACTIVATION_REFUSAL_REASON.containerNotRunning,
            verified: false
        }
    }

    if (driftedServices.length > 0) {
        return {
            driftedServices,
            reason  : POST_ACTIVATION_REFUSAL_REASON.configHashDrift,
            verified: false
        }
    }

    const verifiedServices = Object.keys(expectedHashes).sort(),
          missingImageMeta = verifiedServices.filter(service => {
              const observed = byService.get(service);
              return !observed.imageRef || !observed.runningImageId
          });

    if (missingImageMeta.length > 0) {
        return {
            error   : `missing container image metadata for service(s): ${missingImageMeta.join(', ')}`,
            reason  : POST_ACTIVATION_REFUSAL_REASON.imageInspectFailed,
            verified: false
        }
    }

    let currentImageIds;

    try {
        currentImageIds = await observeCurrentImageIds({
            execFileFn,
            imageRefs: verifiedServices.map(service => byService.get(service).imageRef)
        })
    } catch (error) {
        return {
            error   : error.message,
            reason  : POST_ACTIVATION_REFUSAL_REASON.imageInspectFailed,
            verified: false
        }
    }

    const driftedImages = [];

    for (const service of verifiedServices) {
        const observed       = byService.get(service),
              currentImageId = currentImageIds[observed.imageRef];

        if (observed.runningImageId !== currentImageId) {
            driftedImages.push({
                currentImageId,
                imageRef      : observed.imageRef,
                runningImageId: observed.runningImageId,
                service
            })
        }
    }

    if (driftedImages.length > 0) {
        return {
            driftedImages,
            reason  : POST_ACTIVATION_REFUSAL_REASON.imageDrift,
            verified: false
        }
    }

    const postMutationTargetConfigDigest = computeContainerConfigDigest(inspected, {composeProject}),
          verifiedImages                 = Object.fromEntries(verifiedServices.map(service => [service, byService.get(service).runningImageId]));

    const verifiedReceipt = await writeDurableActivationReceipt({
        fsModule,
        receipt: {
            ...receipt,
            postMutationTargetConfigDigest,
            status    : 'verified',
            verifiedAt: now,
            verifiedImages,
            verifiedServices
        },
        receiptPath
    });

    return {
        postMutationTargetConfigDigest,
        reason  : null,
        receipt : verifiedReceipt,
        verified: true,
        verifiedImages,
        verifiedServices
    }
}

/**
 * @summary Parses CLI arguments for `activationGate.mjs` subcommands (`authorize`, `verify-post`).
 * @param {String[]} argv `process.argv.slice(2)`.
 * @returns {Object} Structured options.
 * @throws {Error} On missing/unknown mode or option without value.
 */
export function parseActivationGateArgs(argv) {
    const [mode, ...rest] = argv,
          options         = {
              asJson                : false,
              composeFiles          : [],
              composeProject        : null,
              envFile               : null,
              maxReceiptAgeMs       : DEFAULT_MAX_RECEIPT_AGE_MS,
              mode,
              outputReceiptPath     : null,
              profiles              : [],
              receiptPath           : null,
              runId                 : null,
              selectedStageReceiptId: null
          };

    if (mode !== 'authorize' && mode !== 'verify-post') {
        throw new Error(`Unknown activationGate mode "${mode ?? ''}". Expected "authorize" or "verify-post".`)
    }

    const takeValue = (flag, index) => {
        const value = rest[index + 1];

        if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
            throw new Error(`Option ${flag} requires a value`)
        }

        return value
    };

    for (let i = 0; i < rest.length; i++) {
        const flag = rest[i];

        if (flag === '--json') {
            options.asJson = true;
            continue
        }

        if (flag === '--receipt') {
            options.receiptPath = takeValue(flag, i);
            i++;
            continue
        }

        if (flag === '--out') {
            options.outputReceiptPath = takeValue(flag, i);
            i++;
            continue
        }

        if (flag === '--stage-receipt-id') {
            options.selectedStageReceiptId = takeValue(flag, i);
            i++;
            continue
        }

        if (flag === '--compose-project') {
            options.composeProject = takeValue(flag, i);
            i++;
            continue
        }

        if (flag === '--compose-file') {
            options.composeFiles.push(...parseComposeFileList(takeValue(flag, i)));
            i++;
            continue
        }

        if (flag === '--env-file') {
            options.envFile = takeValue(flag, i);
            i++;
            continue
        }

        if (flag === '--profile') {
            options.profiles.push(takeValue(flag, i));
            i++;
            continue
        }

        if (flag === '--run-id') {
            options.runId = takeValue(flag, i);
            i++;
            continue
        }

        if (flag === '--max-age-ms') {
            const parsed = Number(takeValue(flag, i));

            if (!Number.isFinite(parsed) || parsed <= 0) {
                throw new Error('--max-age-ms must be a positive finite number')
            }

            options.maxReceiptAgeMs = parsed;
            i++;
            continue
        }

        throw new Error(`Unknown option: ${flag}`)
    }

    return options
}

/**
 * @summary CLI entrypoint. Exit 0 authorizes/verifies; exit 1 refuses.
 * @returns {Promise<void>}
 */
async function main() {
    const opts = parseActivationGateArgs(process.argv.slice(2)),
          now  = new Date().toISOString();

    if (opts.mode === 'authorize') {
        const result = await authorizeDurableActivation({
            composeProject        : opts.composeProject,
            maxReceiptAgeMs       : opts.maxReceiptAgeMs,
            now,
            outputReceiptPath     : opts.outputReceiptPath,
            receiptPath           : opts.receiptPath,
            runId                 : opts.runId,
            selectedStageReceiptId: opts.selectedStageReceiptId
        });

        if (opts.asJson) {
            console.log(JSON.stringify(result, null, 2))
        } else if (result.decision === ACTIVATION_DECISION.authorize) {
            console.log(`[activation-gate] AUTHORIZED (${result.observedTargetConfigDigest}, age ${result.receiptAgeMs}ms)`)
        } else {
            console.error(`[activation-gate] REFUSED (${result.reason})${result.error ? `: ${result.error}` : ''}`)
        }

        if (result.decision !== ACTIVATION_DECISION.authorize) {
            process.exit(1)
        }

        return
    }

    const result = await verifyPostActivationContainers({
        composeFiles  : opts.composeFiles,
        composeProject: opts.composeProject,
        envFile       : opts.envFile,
        now,
        profiles      : opts.profiles,
        receiptPath   : opts.receiptPath,
        runId         : opts.runId
    });

    if (opts.asJson) {
        console.log(JSON.stringify(result, null, 2))
    } else if (result.verified) {
        console.log(`[activation-gate] VERIFIED (${result.verifiedServices.length} service(s), ${result.postMutationTargetConfigDigest})`)
    } else {
        console.error(`[activation-gate] POST-ACTIVATION REFUSED (${result.reason}): ${JSON.stringify(result)}`)
    }

    if (!result.verified) {
        process.exit(1)
    }
}

if (isEntryModule(import.meta.url)) {
    main().catch(error => {
        console.error(`[activation-gate] FATAL: ${error.message}`);
        process.exit(1)
    })
}
