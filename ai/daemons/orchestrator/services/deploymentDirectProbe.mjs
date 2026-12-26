import {readFile} from 'node:fs/promises';
import AiConfig   from '../../../config.mjs';
import {
    RUN_HEALTHCHECK_PROBE_DISPOSITION,
    runHealthcheck
} from '../../../scripts/diagnostics/mcpHealthcheck.mjs';

/**
 * @module ai/daemons/orchestrator/services/deploymentDirectProbe
 * @summary Shared direct endpoint-probe execution, bearer-token reading, disposition resolution,
 * and failure classification for `Orchestrator` and `DeploymentStateBridgeService`.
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
 * @summary Reads a trimmed bearer token from a secret file without disclosing its value.
 * @param {Object} [options={}]
 * @param {String|null} [options.filePath] Secret file path; empty or null skips reading.
 * @param {String} [options.logPrefix='[DirectProbe]'] Log-line prefix for failure warnings.
 * @param {String} [options.targetLabel='direct probe'] Target label appended to failure warnings.
 * @param {Boolean} [options.requireNonEmpty=false] Warn when the file exists but trims to empty.
 * @param {Function|null} [options.writeLog] Optional `(level, message) => void` log sink.
 * @returns {Promise<String|null>} Trimmed bearer token, or `null` when unset or unusable.
 */
export async function readBridgeBearerToken({
    filePath, logPrefix = '[DirectProbe]', targetLabel = 'direct probe', requireNonEmpty = false, writeLog
} = {}) {
    if (!filePath) return null;

    try {
        const token = (await readFile(filePath, 'utf8')).trim();
        if (!token && requireNonEmpty) throw new Error('bearer-token file contains no credential');
        return token || null;
    } catch (error) {
        writeLog?.('WARN', `${logPrefix} bearer-token file '${filePath}' unusable for ${targetLabel}: ${error.message}`);
        return null;
    }
}

/**
 * @summary Resolves a service's declared direct-probe URL, loads its bearer token, and runs the healthcheck probe.
 * @param {Object} [options={}]
 * @param {String} options.serviceKey Compose service key matched against declared probe URL hostnames.
 * @param {String} options.clientName MCP client name forwarded to the probe.
 * @param {String} [options.identity=options.clientName] Caller identity forwarded to the probe.
 * @param {String} [options.logPrefix='[DirectProbe]'] Log-line prefix for bearer-token warnings.
 * @param {String} [options.targetLabel=options.serviceKey] Target label for bearer-token warnings.
 * @param {Boolean} [options.requireNonEmpty=false] Forwarded to {@link readBridgeBearerToken}.
 * @param {Function} [options.probeFn=runHealthcheck] Healthcheck probe seam.
 * @param {Object} [options.probeOptions={}] Additional probe flags merged into the probe invocation.
 * @param {Function|null} [options.writeLog] Optional `(level, message) => void` log sink.
 * @returns {Promise<{probed: Boolean, result: *}>} `{probed: false, result: null}` when no URL matches `serviceKey`.
 */
export async function runDirectBridgeProbe({
    serviceKey, clientName, identity = clientName, logPrefix = '[DirectProbe]',
    targetLabel = serviceKey, requireNonEmpty = false, probeFn = runHealthcheck, probeOptions = {}, writeLog
} = {}) {
    const bridgeConfig = AiConfig.orchestrator.deploymentStateBridge,
          urls         = Array.isArray(bridgeConfig.directProbeUrls) ? bridgeConfig.directProbeUrls : [],
          url          = urls.find(candidate => URL.parse(candidate)?.hostname === serviceKey);

    if (!url) return {probed: false, result: null};

    const bearerToken = await readBridgeBearerToken({
        filePath: bridgeConfig.bearerTokenFile, logPrefix, targetLabel, requireNonEmpty, writeLog
    });

    return {
        probed: true,
        result: await probeFn({
            url, clientName, identity, bearerToken,
            expectedStatus: bridgeConfig.directProbeExpectedStatus,
            timeoutMs     : bridgeConfig.directProbeTimeoutMs,
            ...probeOptions
        })
    };
}
