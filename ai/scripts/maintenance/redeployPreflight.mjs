import fs              from 'fs-extra';
import path            from 'path';
import {fileURLToPath} from 'url';

// Neo namespace bootstrap (entry-point invariant) — this is an operator-runnable driver, and the
// restorability probe it consumes reaches config-backed services.
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';
import AiConfig        from '../../config.mjs';

import {verifyLatestBackupRestorable} from './restore.mjs';
import {isEntryModule}                from '../../services/shared/isEntryModule.mjs';
import {
    BIND_MOUNT_CHECK_STATE,
    observeProjectBindMounts
} from './bindMountDrift.mjs';
import {
    observePrimaryStoreVolume,
    PRIMARY_STORE_VOLUME_NAME,
    PRIMARY_VOLUME_STATE
} from '../../services/fleet/primaryStoreVolume.mjs';

/**
 * @module ai/scripts/maintenance/redeployPreflight
 * @summary Refuses a container-affecting deploy unless a verified, non-empty, restorable
 * pre-transition bundle exists — or the operator has explicitly declared initialization plus its
 * Compose project identity, and the Docker plane confirms that no primary-store volume exists for
 * that declared project.
 *
 * ## What this can and cannot protect
 *
 * We own no destructive path. `DEPLOYMENT_RUNTIME_LIFECYCLE_OPERATIONS` is frozen to `['restart']`
 * and `docker compose down` appears in no script in this repository. The data loss that produced
 * this work came from an operator command driven by a tenant-authored checklist, and **no guard
 * here can intercept that.**
 *
 * So the refusal goes where we do have leverage: the reference deploy script is the CI-neutral
 * substrate teams adapt, so a preflight that exits non-zero there is inherited by everyone who
 * adapts it. It also correctly guards `up -d --build`, which recreates containers. A guarantee that
 * lives only in a runbook binds only readers of that runbook — and in the incident, the runbook that
 * was actually followed was one we do not own and cannot edit.
 *
 * ## Why an explicit initialization mode rather than a heuristic
 *
 * A genuine first deployment and a plane whose backup root was destroyed or relocated **both
 * present as absence** on the host filesystem. Nothing about "no bundle here" says which one it is,
 * so keying the refusal on that absence alone would either block the first legitimate deploy or
 * fail open on an established plane. The operator therefore DECLARES initialization, while the
 * preflight also observes the independently durable Compose primary-store volume. The project
 * selector is part of that declaration: a defaulted or missing identity cannot authorize this path,
 * because project-scoped absence is not plane-wide absence on a multi-project host.
 *
 * The marker lives beside the bundles on the host bind-mount, which survives ordinary container
 * recreation. The primary store lives in a Docker named volume, a separate durability domain. A
 * read-only label query can therefore still prove prior plane state after the marker or entire
 * backup root is lost, without starting or exec-ing a probe container. `verifyLatestBackupRestorable`
 * only enumerates `backup-*` directories, so a dotfile marker can never be mistaken for a bundle.
 */

const __filename = fileURLToPath(import.meta.url);

export {
    BIND_MOUNT_CHECK_STATE,
    observePrimaryStoreVolume,
    observeProjectBindMounts,
    PRIMARY_STORE_VOLUME_NAME,
    PRIMARY_VOLUME_STATE
};

/**
 * Marker filename. A dotfile beside the bundles: same surviving mount, invisible to bundle
 * enumeration.
 * @type {String}
 */
export const INITIALIZATION_MARKER_FILENAME = '.deployment-initialized';

/**
 * Verdicts this preflight can return. `PROCEED_*` variants are distinct so a deploy log records WHY
 * it was allowed — "it proceeded" and "it proceeded because the operator declared a first install"
 * are different facts, and an audit that cannot tell them apart cannot answer whether a wipe was
 * authorised.
 * @type {Object}
 */
export const REDEPLOY_PREFLIGHT_DECISION = Object.freeze({
    PROCEED_INITIALIZING             : 'PROCEED_INITIALIZING',
    PROCEED_MARKER_RECOVERED         : 'PROCEED_MARKER_RECOVERED',
    PROCEED_VERIFIED                 : 'PROCEED_VERIFIED',
    REFUSE_ALREADY_INITIALIZED       : 'REFUSE_ALREADY_INITIALIZED',
    REFUSE_INCOMPLETE_RECOVERY_SOURCE: 'REFUSE_INCOMPLETE_RECOVERY_SOURCE',
    REFUSE_MISSING_BIND_MOUNT_SOURCE : 'REFUSE_MISSING_BIND_MOUNT_SOURCE',
    REFUSE_NO_VERIFIED_BUNDLE        : 'REFUSE_NO_VERIFIED_BUNDLE',
    REFUSE_PLANE_STATE_UNKNOWN       : 'REFUSE_PLANE_STATE_UNKNOWN'
});

/**
 * @summary Builds a refusal verdict when any plane container bind-mounts a missing host path.
 * @param {Array<Object>} missingBindMounts Missing host bind-mount entries.
 * @returns {{decision: String, proceed: Boolean, writeMarker: Boolean, reason: String}}
 */
function buildMissingBindMountRefusal(missingBindMounts) {
    const details = missingBindMounts.map(entry => {
        const remediation = entry.remediation ? ` (remediation: ${entry.remediation})` : '';

        return `${entry.service} (${entry.containerName}): missing host bind source '${entry.source}' -> '${entry.target}'${remediation}`
    });

    return {
        decision   : REDEPLOY_PREFLIGHT_DECISION.REFUSE_MISSING_BIND_MOUNT_SOURCE,
        proceed    : false,
        writeMarker: false,
        reason     : `Missing host bind-mount source path(s) detected — cannot safely recreate or restart affected containers: ${details.join('; ')}`
    }
}

/**
 * @summary The truth table. PURE — no filesystem, no config, no probe.
 *
 * Separated so the decision is testable without a deployment and reviewable without reading IO
 * plumbing. Every ambiguous state fails closed; the only paths that proceed are a declared
 * initialization, a verified bundle, or a verified bundle recovering a lost marker.
 *
 * @param {Object} options
 * @param {Boolean} options.markerPresent Whether this host has recorded a prior deployment.
 * @param {Boolean} options.initializeRequested Whether the operator passed the explicit flag.
 * @param {String|null} [options.primaryVolumeState=null] Docker primary-volume observation.
 * @param {Boolean} options.priorStateEvidence Whether the bundle proves a plane existed.
 * @param {Boolean} options.recoverySourceAuthorized Whether the bundle is complete enough to restore.
 * @param {String[]|null} [options.emptySubsystems=null] Named empty recovery substrates, when measured.
 * @param {Array<Object>} [options.missingBindMounts=[]] Missing host bind-mount sources on plane containers.
 * @param {String} options.verdictCode A `verifyLatestBackupRestorable` code.
 * @returns {{decision: String, proceed: Boolean, writeMarker: Boolean, reason: String}}
 */
export function evaluateRedeployPreconditions({
    markerPresent,
    initializeRequested,
    primaryVolumeState = null,
    priorStateEvidence,
    recoverySourceAuthorized,
    emptySubsystems = null,
    missingBindMounts = [],
    verdictCode
}) {
    // Authorization cannot coherently exist without prior state. A malformed caller presenting
    // that cross-product cell is refused on both paths: the claim blocks initialization, while the
    // missing corroborating fact prevents an ordinary deploy.
    const bundleProvesPriorState   = priorStateEvidence === true || recoverySourceAuthorized === true,
          bundleAuthorizesRecovery = priorStateEvidence === true && recoverySourceAuthorized === true,
          hasMissingBindMounts     = Array.isArray(missingBindMounts) && missingBindMounts.length > 0;

    if (initializeRequested) {
        const priorEvidence = [];

        if (markerPresent) {
            priorEvidence.push('the initialization marker')
        }
        if (bundleProvesPriorState) {
            priorEvidence.push('a bundle containing prior-state rows')
        }
        if (primaryVolumeState === PRIMARY_VOLUME_STATE.PRESENT) {
            priorEvidence.push('the Compose-labeled primary-store volume')
        }

        // Destructive-path ordering is load-bearing: every proof of prior state must win BEFORE the
        // initialization proceed branch. The old ordering consulted only the marker and ignored even
        // a RESTORABLE bundle when the marker was missing.
        if (priorEvidence.length > 0) {
            return {
                decision   : REDEPLOY_PREFLIGHT_DECISION.REFUSE_ALREADY_INITIALIZED,
                proceed    : false,
                writeMarker: false,
                reason     : `--initialize cannot apply because prior deployment is proven by ${priorEvidence.join(', ')}. Remove the flag to run an ordinary redeploy; if you intend to discard the existing plane, do that deliberately and separately.`
            }
        }

        // `absent` is the sole authorizing observation. Missing, malformed, ambiguous, and failed
        // observations all remain unknown and fail closed under a distinct audit code.
        if (primaryVolumeState !== PRIMARY_VOLUME_STATE.ABSENT) {
            return {
                decision   : REDEPLOY_PREFLIGHT_DECISION.REFUSE_PLANE_STATE_UNKNOWN,
                proceed    : false,
                writeMarker: false,
                reason     : `--initialize requires proof that the Compose primary-store volume is absent; observed ${primaryVolumeState ?? 'no result'}. No plane mutation is authorized.`
            }
        }

        // Declared first deployment: no marker, no restorable bundle, and the independent Docker
        // plane observer positively measured that the primary-store volume does not exist.
        if (hasMissingBindMounts) {
            return buildMissingBindMountRefusal(missingBindMounts)
        }

        return {
            decision   : REDEPLOY_PREFLIGHT_DECISION.PROCEED_INITIALIZING,
            proceed    : true,
            writeMarker: true,
            reason     : 'Initialization declared by the operator; no marker or restorable bundle exists, and the Compose primary-store volume is absent.'
        }
    }

    // Row 4 — the ordinary verified redeploy.
    if (markerPresent && bundleAuthorizesRecovery) {
        if (hasMissingBindMounts) {
            return buildMissingBindMountRefusal(missingBindMounts)
        }

        return {
            decision   : REDEPLOY_PREFLIGHT_DECISION.PROCEED_VERIFIED,
            proceed    : true,
            writeMarker: false,
            reason     : 'A verified, non-empty, restorable pre-transition bundle exists.'
        }
    }

    // Row 2 — no marker but a verified bundle. The bundle PROVES prior state, so the missing marker
    // is the anomaly rather than the deployment. Recorded rather than refused, otherwise a host that
    // lost its marker independently of its bundles could never deploy again.
    if (bundleAuthorizesRecovery) {
        if (hasMissingBindMounts) {
            return buildMissingBindMountRefusal(missingBindMounts)
        }

        return {
            decision   : REDEPLOY_PREFLIGHT_DECISION.PROCEED_MARKER_RECOVERED,
            proceed    : true,
            writeMarker: true,
            reason     : 'No initialization marker, but a verified restorable bundle proves a prior deployment; recording the marker.'
        }
    }

    // A partially populated bundle proves the plane existed but does not authorize a deploy. This
    // refusal deliberately never recommends `--initialize`: the same prior-state fact blocks that
    // destructive declaration above, and suggesting it here would reopen the exact interlock.
    if (bundleProvesPriorState) {
        const detail = Array.isArray(emptySubsystems) && emptySubsystems.length > 0
            ? `empty recovery subsystem(s): ${emptySubsystems.join(', ')}`
            : 'recovery-source completeness could not be established';

        return {
            decision   : REDEPLOY_PREFLIGHT_DECISION.REFUSE_INCOMPLETE_RECOVERY_SOURCE,
            proceed    : false,
            writeMarker: false,
            reason     : `A bundle proves prior deployment but cannot authorize recovery (${detail}). No plane mutation is authorized.`
        }
    }

    // Rows 3 and 5 — every remaining state. Absent root, no bundles, empty bundle, torn bundle: all
    // indistinguishable from a destroyed or relocated plane, and this is the state the incident was
    // in. Fail closed.
    return {
        decision   : REDEPLOY_PREFLIGHT_DECISION.REFUSE_NO_VERIFIED_BUNDLE,
        proceed    : false,
        writeMarker: false,
        reason     : markerPresent
            ? `This host has deployed before and has no usable pre-transition bundle (${verdictCode}). Proceeding could cross into an unrecoverable plane.`
            : `No prior deployment is recorded and no usable bundle exists (${verdictCode}). This is indistinguishable from a destroyed or relocated plane. If this is genuinely a first install, pass --initialize to say so.`
    }
}

/**
 * @summary Reads the initialization marker.
 * @param {Object} options
 * @param {String} options.backupRoot Bundle root on the surviving host mount.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<Boolean>}
 */
export async function readInitializationMarker({backupRoot, fsModule = fs}) {
    return fsModule.pathExists(path.join(backupRoot, INITIALIZATION_MARKER_FILENAME))
}

/**
 * @summary Records that this host has deployed, so a later absence is informative.
 * @param {Object} options
 * @param {String} options.backupRoot Bundle root on the surviving host mount.
 * @param {String} options.decision Decision that authorised the write.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<void>}
 */
export async function writeInitializationMarker({backupRoot, decision, fsModule = fs}) {
    await fsModule.ensureDir(backupRoot);
    await fsModule.writeJson(
        path.join(backupRoot, INITIALIZATION_MARKER_FILENAME),
        {decision, initializedAt: new Date().toISOString()},
        {spaces: 2}
    )
}

/**
 * @summary Runs the preflight: probe, marker, decision, and the marker write on success.
 *
 * The marker is written only AFTER the decision authorises it, and never on a refusal — a refused
 * deploy must leave the host exactly as it found it, or the next run would read a marker recording a
 * deployment that never happened.
 *
 * @param {Object} [options]
 * @param {String} [options.backupRoot] Bundle root. Defaults to the resolved leaf.
 * @param {String} [options.composeProject] Compose project used for the exact volume-label lookup.
 * @param {Boolean} [options.initializeRequested=false] Explicit initialization declaration.
 * @param {Object} [options.logger=console] Log sink.
 * @param {Function} [options.probeFn=verifyLatestBackupRestorable] Probe seam.
 * @param {Function} [options.primaryVolumeProbeFn=observePrimaryStoreVolume] Docker observer seam.
 * @param {Function} [options.bindMountProbeFn=observeProjectBindMounts] Bind-mount observer seam.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<Object>}
 */
export async function runRedeployPreflight({
    backupRoot,
    composeProject,
    initializeRequested  = false,
    logger               = console,
    probeFn              = verifyLatestBackupRestorable,
    primaryVolumeProbeFn = observePrimaryStoreVolume,
    bindMountProbeFn     = observeProjectBindMounts,
    fsModule             = fs
} = {}) {
    const resolvedRoot  = backupRoot ?? AiConfig.backupPath,
          markerPresent = await readInitializationMarker({backupRoot: resolvedRoot, fsModule}),
          verdict       = await probeFn({backupRoot: resolvedRoot, logger}),
          primaryVolume = initializeRequested
              ? await primaryVolumeProbeFn({composeProject})
              : {reason: 'not-required-for-ordinary-redeploy', state: null},
          preBindOutcome = evaluateRedeployPreconditions({
              emptySubsystems         : verdict.emptySubsystems ?? null,
              initializeRequested,
              markerPresent,
              missingBindMounts       : [],
              primaryVolumeState      : primaryVolume.state,
              priorStateEvidence      : verdict.priorStateEvidence === true,
              recoverySourceAuthorized: verdict.recoverySourceAuthorized === true,
              verdictCode             : verdict.code
          }),
          // Do not invoke Docker for bind-mount checks when bundle/prior-state preconditions already
          // refuse: an ordinary redeploy without a verified bundle must fail BEFORE touching Docker.
          bindMountCheck = !preBindOutcome.proceed
              ? {
                  state           : BIND_MOUNT_CHECK_STATE.SKIPPED,
                  reason          : 'preconditions-refused-before-bind-mount-check',
                  containerCount  : 0,
                  checkedBindCount: 0,
                  missingHostPaths: []
              }
              : (composeProject
                  ? await bindMountProbeFn({composeProject})
                  : {
                      state           : BIND_MOUNT_CHECK_STATE.SKIPPED,
                      reason          : 'compose-project-unavailable',
                      containerCount  : 0,
                      checkedBindCount: 0,
                      missingHostPaths: []
                  }),
          outcome        = preBindOutcome.proceed
              ? evaluateRedeployPreconditions({
                  emptySubsystems         : verdict.emptySubsystems ?? null,
                  initializeRequested,
                  markerPresent,
                  missingBindMounts       : bindMountCheck.missingHostPaths || [],
                  primaryVolumeState      : primaryVolume.state,
                  priorStateEvidence      : verdict.priorStateEvidence === true,
                  recoverySourceAuthorized: verdict.recoverySourceAuthorized === true,
                  verdictCode             : verdict.code
              })
              : preBindOutcome;

    if (outcome.proceed && outcome.writeMarker) {
        await writeInitializationMarker({backupRoot: resolvedRoot, decision: outcome.decision, fsModule});
    }

    return {
        ...outcome,
        backupRoot             : resolvedRoot,
        bundleRoot             : verdict.bundleRoot ?? null,
        composeProject         : composeProject ?? null,
        markerPresent,
        primaryVolumeErrorCode : primaryVolume.errorCode ?? null,
        primaryVolumeMatchCount: primaryVolume.matchCount ?? null,
        primaryVolumeName      : primaryVolume.volumeName ?? null,
        primaryVolumeReason    : primaryVolume.reason,
        primaryVolumeState     : primaryVolume.state,
        bindMountState         : bindMountCheck.state,
        bindMountReason        : bindMountCheck.reason,
        bindMountContainerCount: bindMountCheck.containerCount ?? 0,
        bindMountCheckedCount  : bindMountCheck.checkedBindCount ?? 0,
        missingBindMounts      : bindMountCheck.missingHostPaths || [],
        // The probe's own split facts travel with the decision so a deploy log records WHY, not just
        // whether. Vector rows plus the integrity census prove prior state; the integrity-derived
        // authorization is separate.
        emptySubsystems         : verdict.emptySubsystems ?? null,
        priorStateEvidence      : verdict.priorStateEvidence === true,
        recoverySourceAuthorized: verdict.recoverySourceAuthorized === true,
        verdictCode             : verdict.code,
        verdictReason           : verdict.reason ?? null,
        rowTotal                : verdict.rowTotal ?? null
    }
}

/**
 * @summary Reads a required value from a two-token CLI option.
 * @param {String[]} argv CLI argument vector without the executable and script path.
 * @param {String} option Option name, including its leading dashes.
 * @returns {String|null}
 */
function readCliOption(argv, option) {
    const index = argv.indexOf(option),
          value = index === -1 ? null : argv[index + 1];

    return typeof value === 'string' && value.length > 0 && !value.startsWith('--') ? value : null
}

/**
 * @summary CLI entrypoint. Exit 0 proceeds; exit 1 refuses.
 * @returns {Promise<void>}
 */
async function main() {
    const args                = process.argv.slice(2),
          initializeRequested = args.includes('--initialize'),
          asJson              = args.includes('--json'),
          composeProject      = readCliOption(args, '--compose-project'),
          result              = await runRedeployPreflight({composeProject, initializeRequested});

    if (asJson) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        console.log(`[preflight] ${result.decision}`);
        console.log(`[preflight] ${result.reason}`);
        console.log(`[preflight] bundle root: ${result.backupRoot} (marker ${result.markerPresent ? 'present' : 'absent'}, probe ${result.verdictCode}${result.rowTotal === null ? '' : `, ${result.rowTotal} rows`})`);
        if (result.primaryVolumeState !== null) {
            console.log(`[preflight] primary volume: ${result.primaryVolumeState} (${result.primaryVolumeReason}${result.primaryVolumeName === null ? '' : `, ${result.primaryVolumeName}`})`);
        }
        if (result.bindMountState !== BIND_MOUNT_CHECK_STATE.SKIPPED) {
            console.log(`[preflight] bind mounts: ${result.bindMountState} (${result.bindMountReason}, ${result.bindMountContainerCount} container(s), ${result.bindMountCheckedCount} bind(s), ${result.missingBindMounts.length} missing)`);

            for (const entry of result.missingBindMounts) {
                console.log(`[preflight]   missing: ${entry.service} (${entry.containerName}) '${entry.source}' -> '${entry.target}' (remediation: ${entry.remediation})`);
            }
        }
    }

    if (!result.proceed) {
        console.error('[preflight] REFUSING to proceed. A read-only Docker metadata query may have run; no container lifecycle mutation was invoked.');
        process.exit(1);
    }
}

if (isEntryModule(import.meta.url)) {
    main().catch(error => {
        // A preflight that cannot decide must REFUSE. Failing open here would make an unreadable
        // bundle root indistinguishable from a verified one, which is the whole defect inverted.
        console.error(`[preflight] FATAL: ${error.message}`);
        console.error('[preflight] REFUSING to proceed. A read-only Docker metadata query may have run; no container lifecycle mutation was invoked.');
        process.exit(1);
    });
}
