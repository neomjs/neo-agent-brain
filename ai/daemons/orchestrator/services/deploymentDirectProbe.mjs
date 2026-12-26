import {readFile} from 'node:fs/promises';
import AiConfig   from '../../../config.mjs';
import {
    RUN_HEALTHCHECK_PROBE_DISPOSITION,
    runHealthcheck
} from '../../../scripts/diagnostics/mcpHealthcheck.mjs';
import {
    copyArray,
    numberOrNull
} from '../../../services/memory-core/helpers/deploymentStateBridgeStore.mjs';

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
    const pickOwned = (target, keys, allowFn = false) => {
              if (!target || (typeof target !== 'object' && !(allowFn && typeof target === 'function'))) return null;
              if (!keys.some(key => Object.hasOwn(target, key))) return null;

              let value;

              for (const key of keys) value = value ?? target[key];
              return {value};
          },
          resolve          = (keys, fallback) => {
              const owned = pickOwned(carrier, keys) ?? pickOwned(probe, keys, true);
              return owned ? owned.value : fallback;
          },
          probeDisposition = resolve(['probeDisposition', 'disposition'], fallbackDisposition.probeDisposition),
          rawEffect        = resolve(['interventionEffect', 'probeEffects', 'effects'], fallbackDisposition.interventionEffect);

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
    const verdict = error?.probeTiming?.verdict,
          message = verdict === 'service-unresponsive'
              ? 'service-unresponsive'
              : verdict !== 'probe-starved' && STATUS_MISMATCH_MESSAGE.test(error?.message || '')
                  ? 'status-not-accepted'
                  : null;

    if (!message) return null;

    return {
        ok  : false,
        name: 'direct-endpoint-probe',
        message,
        ...resolveBridgeProbeDisposition(error, probe, RUN_HEALTHCHECK_PROBE_DISPOSITION),
        ...(acknowledgeIntervention === undefined ? {} : {acknowledgeIntervention: Boolean(acknowledgeIntervention)})
    };
}

/**
 * @summary Derives a probe FAILURE RATE from the health-check ring, so degraded-but-serving is sayable.
 *
 * **A container runtime flips to `unhealthy` only after `retries` CONSECUTIVE failures.** At
 * `retries: 12` that is two unbroken minutes, so a service failing a third of its probes
 * indefinitely resets the streak on every success and is *structurally incapable* of ever being
 * marked unhealthy. The layer can say **dead** and it can say **healthy**; it has no way to say
 * **degraded-but-serving**, which is the state a saturated or contended plane actually occupies.
 *
 * A binary derived from consecutiveness cannot express a rate, and degradation is a rate. The
 * evidence was already being fetched and thrown away: `State.Health.Log` is a ring of recent probe
 * results carrying each `ExitCode`. Nothing here probes anything new — it reads what the existing
 * `inspect` already returned.
 *
 * Observed on the canonical plane while every surface reported `healthy`: four failures and one
 * success in the ring, with `FailingStreak` oscillating 4 → 0. Both numbers were true; neither was
 * reportable as degradation, and two maintainer seats worked in that state for hours.
 *
 * `failingStreak` travels alongside deliberately — the streak measures PHASE (how far into the
 * current run of failures we are), the rate measures HEALTH. Publishing the streak alone is what
 * made an oscillating service look recovered every time it happened to be observed after a pass.
 *
 * @param {Object} [health] The `State.Health` object from a container inspect.
 * @returns {Object} Bounded reliability summary (`not-applicable`, `unavailable`, or `available`).
 */
export function summarizeProbeReliability(health) {
    // NOT-APPLICABLE and UNAVAILABLE are different facts and must not collapse. A container that
    // declares no healthcheck has nothing to report; one that declares a healthcheck and has not
    // been sampled yet has something to report and does not know it. Returning the same value for
    // both makes an unsampled service read as an unprobeable one — which is how "no data" gets
    // mistaken for "no concern".
    if (!health || typeof health !== 'object') {
        return {status: 'not-applicable', reason: 'no-healthcheck-declared'};
    }

    const log = copyArray(health.Log);

    if (log.length === 0) {
        return {status: 'unavailable', reason: 'no-samples-yet'};
    }

    // A probe passes on exit 0 and fails on anything else, INCLUDING -1 — which is how a runtime
    // reports "the check exceeded its own timeout". Treating a non-finite or negative code as
    // "not a failure" would discard exactly the timeouts this summary exists to count.
    const sampleCount  = log.length,
          failureCount = log.filter(entry => entry?.ExitCode !== 0).length;

    // RAW FACTS ONLY — deliberately no verdict. An earlier revision published a `disposition`
    // naming the service `nominal` / `degraded-but-serving` / `failing`, and that was an unlicensed
    // classification: a bounded observation of probe outcomes cannot decide whether a service is
    // serving. It also produced wrong answers — an already-unhealthy container with one pass and one
    // failure read as "degraded-but-serving", and a single old failure followed by four passes read
    // identically to an actively-degrading one, because a flat ring carries no recency.
    //
    // The rate is the fact the healthy/unhealthy binary cannot express; who is serving is the
    // consumer's decision, made with the runtime's own verdict alongside.
    return {
        status       : 'available',
        sampleCount,
        failureCount,
        // Rounded to three places: this is read by humans and compared across polls, and an
        // unrounded ratio invites a false precision the 5-entry ring cannot support.
        failureRate  : Math.round((failureCount / sampleCount) * 1000) / 1000,
        failingStreak: numberOrNull(health.FailingStreak)
    };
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
