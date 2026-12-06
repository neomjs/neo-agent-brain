import {
    RUN_HEALTHCHECK_PROBE_DISPOSITION,
    runHealthcheck
} from '../../../scripts/diagnostics/mcpHealthcheck.mjs';

/**
 * @module ai/daemons/orchestrator/services/deploymentDirectProbe
 * @summary Direct endpoint-probe disposition, failure classification, and `identity-publication`
 * readiness projection shared by `DeploymentStateBridgeService`.
 */

/**
 * The message `runHealthcheck` produces when the server ANSWERED and reported a status outside the
 * accepted set. Matched rather than re-thrown with a code because that module is also a container
 * healthcheck entrypoint, and adding an error taxonomy to it for one consumer would widen a surface
 * whose whole value is that it stays small.
 * @member {RegExp} STATUS_MISMATCH_MESSAGE
 */
export const STATUS_MISMATCH_MESSAGE = /^Expected healthcheck status /;

/**
 * @summary Resolves definition-owned probe disposition metadata from a probe result, error, or function.
 * @param {Object|Error|null} carrier Result or error carrier.
 * @param {Function|null} probe Probe function definition.
 * @param {Object} fallbackDisposition Canonical definition-owned disposition descriptor.
 * @returns {{probeDisposition: *, interventionEffect: *, declaredProbeDisposition: String}}
 */
export function resolveBridgeProbeDisposition(carrier, probe, fallbackDisposition) {
    const hasCarrierDisposition = Boolean(
        carrier && typeof carrier === 'object' &&
        (Object.hasOwn(carrier, 'probeDisposition') || Object.hasOwn(carrier, 'disposition'))
    );
    const hasProbeDisposition = Boolean(
        probe && (typeof probe === 'function' || typeof probe === 'object') &&
        (Object.hasOwn(probe, 'probeDisposition') || Object.hasOwn(probe, 'disposition'))
    );
    const probeDisposition = hasCarrierDisposition
        ? (carrier.probeDisposition ?? carrier.disposition)
        : hasProbeDisposition
            ? (probe.probeDisposition ?? probe.disposition)
            : fallbackDisposition.probeDisposition;

    const hasCarrierEffect = Boolean(
        carrier && typeof carrier === 'object' &&
        (Object.hasOwn(carrier, 'interventionEffect') || Object.hasOwn(carrier, 'probeEffects') || Object.hasOwn(carrier, 'effects'))
    );
    const hasProbeEffect = Boolean(
        probe && (typeof probe === 'function' || typeof probe === 'object') &&
        (Object.hasOwn(probe, 'interventionEffect') || Object.hasOwn(probe, 'probeEffects') || Object.hasOwn(probe, 'effects'))
    );
    const rawEffect = hasCarrierEffect
        ? (carrier.interventionEffect ?? carrier.probeEffects ?? carrier.effects)
        : hasProbeEffect
            ? (probe.interventionEffect ?? probe.probeEffects ?? probe.effects)
            : fallbackDisposition.interventionEffect;

    return {
        probeDisposition,
        interventionEffect      : Array.isArray(rawEffect) ? [...rawEffect] : rawEffect,
        declaredProbeDisposition: fallbackDisposition.probeDisposition
    };
}

/**
 * @summary Decides whether a failed direct probe is evidence about the SERVICE or about the PROBE.
 * @param {Error} error The rejection from the probe.
 * @param {Object} [options={}]
 * @param {Function} [options.probe=runHealthcheck] Probe definition for disposition inheritance.
 * @param {Boolean} [options.acknowledgeIntervention] Explicit consuming-seam acknowledgement override.
 * @returns {Object|null} A failed-probe descriptor, or `null` when the failure is not service evidence.
 */
export function classifyDirectProbeOutcome(error, {
    probe = runHealthcheck,
    acknowledgeIntervention
} = {}) {
    const verdict     = error?.probeTiming?.verdict,
          disposition = resolveBridgeProbeDisposition(error, probe, RUN_HEALTHCHECK_PROBE_DISPOSITION),
          ackEnvelope = acknowledgeIntervention === undefined
              ? {}
              : {acknowledgeIntervention: Boolean(acknowledgeIntervention)};

    if (verdict === 'service-unresponsive') {
        return {
            ok     : false,
            name   : 'direct-endpoint-probe',
            message: 'service-unresponsive',
            ...disposition,
            ...ackEnvelope
        };
    }

    if (verdict === 'probe-starved') {
        return null;
    }

    return STATUS_MISMATCH_MESSAGE.test(error?.message || '')
        ? {
            ok     : false,
            name   : 'direct-endpoint-probe',
            message: 'status-not-accepted',
            ...disposition,
            ...ackEnvelope
        }
        : null;
}

/**
 * @summary Projects an optional `identity-publication` readiness observation from an `mc-server` direct probe.
 * @param {Object|null} endpointProbe Direct endpoint probe outcome.
 * @returns {{ready: Boolean, state: String, code: String|null, planeId: String|null}|null}
 */
export function projectIdentityPublicationObservation(endpointProbe) {
    const pub = endpointProbe?.identityPublication;

    if (!pub || typeof pub !== 'object' || typeof pub.ready !== 'boolean') {
        return null;
    }

    return {
        ready  : pub.ready,
        state  : typeof pub.state === 'string' && pub.state ? pub.state : (pub.ready ? 'available' : 'unavailable'),
        code   : pub.ready ? null : (typeof pub.code === 'string' && pub.code ? pub.code : 'publication-unavailable'),
        planeId: typeof endpointProbe.plane?.id === 'string' && endpointProbe.plane.id ? endpointProbe.plane.id : null
    };
}
