import {isDeepStrictEqual}                   from 'node:util';
import {classifyHeapExhaustion}              from '../../../daemons/orchestrator/services/containerHealthEvaluators.mjs';
import {CONTAINER_HEALTH_FACT_TYPES as FACT} from '../../../daemons/orchestrator/services/containerHealthFactTypes.mjs';
import {
    DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION,
    readDeploymentStateSnapshot
} from './deploymentStateBridgeStore.mjs';
import {RECOVERY_KNOBS, validateKnobTransaction} from './recoveryKnobRegistry.mjs';

/** @summary The two API services for which the host can check a declared V8 ceiling. */
export const HEAP_CEILING_KNOB_SERVICES = Object.freeze({
    'kb-server-heap-ceiling': 'kb-server',
    'mc-server-heap-ceiling': 'mc-server'
});

/** @summary A refusal contains only a fixed diagnostic, never the input, log tail or filesystem error. */
function refuse(reason) {
    return {status: 'refused', reason}
}

/** @summary A duplicate observation is ambiguous even if one of the two would pass. */
function unique(rows, matches) {
    const found = Array.isArray(rows) ? rows.filter(matches) : [];
    return found.length === 1 ? found[0] : null
}

/** @summary Verify that inspect, logs and the memory limit describe the same Compose container. */
function sameContainer(service, matchesTarget, fresh) {
    let containerId;

    for (const operation of ['inspect', 'logs', 'stats']) {
        const proof = unique(service.proofs, row => row?.operation === operation),
              id    = proof?.target?.containerId;

        if (typeof id !== 'string' || !id.trim() || (containerId && id !== containerId) ||
            proof.recordType !== 'deployment-runtime-access' || proof.capabilityEnvelope !== 'read-observe' ||
            proof.serviceKey !== service.serviceKey || !matchesTarget(proof.targetIdentity) ||
            !fresh(proof.observedAt) || proof.observedAt > service.observedAt ||
            proof.observedAt < Date.parse(service.inspect?.currentRun?.finishedAt)) return false;

        containerId = id
    }
    return true
}

/**
 * @summary Match the authoritative down fact to the stopped run and its exact log interval.
 * Preserve Docker's sub-millisecond stamps when comparing the applied bounds.
 * @param {Object} service Published service row.
 * @param {Object} diagnosis Recovery diagnosis for this service.
 * @returns {String|null} A bounded refusal reason, or null when the attribution agrees.
 * @private
 */
function checkHeapDeath(service, diagnosis) {
    const {inspect, logs, observedAt} = service,
          run                         = inspect?.currentRun,
          start                       = Date.parse(run?.startedAt),
          end                         = Date.parse(run?.finishedAt);

    if (!['exited', 'dead'].includes(run?.status) || run.oomKilled !== false ||
        !(start > 0 && end >= start && end <= observedAt)) return 'no-confirmed-stopped-run';

    if (logs?.incarnationBounded !== true || logs.appliedSince !== run.startedAt ||
        logs.appliedUntil !== run.finishedAt) return 'log-interval-mismatch';

    const down = fact => fact?.type === FACT.containerDown,
          fact = unique(diagnosis.evidenceFacts, down);

    if (fact?.authoritative !== true || fact.serviceKey !== service.serviceKey || fact.observedAt !== observedAt ||
        !isDeepStrictEqual(fact, unique(service.diagnosis.facts, down))) return 'missing-or-conflicting-down-fact';

    const details = fact.details;

    if (details?.heapExhaustion !== true || details.oomKilled !== false || details.status !== run.status ||
        details.exitCode !== run.exitCode || details.declaredHeapCeilingMb !== inspect.declaredHeapCeilingMb ||
        classifyHeapExhaustion({logs, nodeCommand: inspect.nodeCommand, oomKilled: run.oomKilled}).heapExhaustion !== true) {
        return 'heap-exhaustion-unconfirmed'
    }

    return null
}

/**
 * @summary Check an operator's value against a fresh deployment snapshot and the registry's bounds.
 * A proposal carries only the fields needed for independent approval. It has no append authority.
 * @param {Object} options
 * @param {String} options.snapshot Snapshot file selected on the host.
 * @param {String} options.target Service key of the knowledge or memory server.
 * @param {String} options.heapMb Proposed whole MiB from the command line.
 * @param {Number} [now=Date.now()] Observation cut in epoch milliseconds.
 * @returns {Promise<Object>} A proposed transaction or a bounded refusal.
 */
export async function proposeDeploymentHeap({snapshot: filePath, target, heapMb}, now = Date.now()) {
    const knob = Object.keys(HEAP_CEILING_KNOB_SERVICES).find(key => HEAP_CEILING_KNOB_SERVICES[key] === target);

    if (!knob) return refuse('unsupported-service');
    if (!/^[1-9]\d*$/.test(heapMb) || !Number.isSafeInteger(Number(heapMb))) return refuse('invalid-heap-mb');

    const read = await readDeploymentStateSnapshot({filePath, now});

    if (!read.ok) return refuse('snapshot-' + read.status);

    const {snapshot, staleAfterMs} = read,
          fresh                    = value => Number.isSafeInteger(value) && value <= now && now - value <= staleAfterMs,
          matchesTarget            = id => id?.kind === 'compose-service' && id.id === target;

    if (snapshot.recordType !== 'deployment-state-snapshot' || snapshot.schemaVersion !== DEPLOYMENT_STATE_BRIDGE_SCHEMA_VERSION ||
        snapshot.source !== 'orchestrator-deployment-state-bridge' || snapshot.producer?.name !== snapshot.source ||
        snapshot.producer.schemaVersion !== snapshot.schemaVersion || !fresh(snapshot.generatedAt)) return refuse('invalid-snapshot');

    const service = unique(snapshot.services, row => row?.serviceKey === target);

    if (service?.recordType !== 'deployment-service-state' || service.schemaVersion !== 1 ||
        !matchesTarget(service.targetIdentity) || !fresh(service.observedAt)) return refuse('missing-ambiguous-or-stale-service');

    if (!sameContainer(service, matchesTarget, fresh)) return refuse('container-evidence-mismatch');

    const {observedAt, diagnosis: decision} = service,
          diagnosis                         = decision?.diagnosis;

    if (decision?.recordType !== 'container-health-diagnosis-decision' || diagnosis?.type !== 'recovery-diagnosis' ||
        decision.status !== 'diagnosed' || decision.serviceKey !== target || !matchesTarget(decision.targetIdentity) ||
        decision.observedAt !== observedAt || diagnosis?.observedAt !== observedAt || !matchesTarget(diagnosis.targetIdentity) ||
        diagnosis.source !== 'container-health-diagnostics' || diagnosis.recoveryClass !== 'crash' ||
        diagnosis.diagnosisId !== `container-health:${target}:crash:${observedAt}` ||
        diagnosis.details?.classificationReason !== 'lifecycle-crash-heap-exhaustion-declared-ceiling') {
        return refuse('no-matching-heap-diagnosis')
    }

    const reason = checkHeapDeath(service, diagnosis);
    if (reason) return refuse(reason);

    const limit   = service.stats?.memoryLimitBytes,
          ceiling = service.inspect.declaredHeapCeilingMb;

    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(ceiling) || ceiling <= 0) {
        return refuse('missing-runtime-bounds')
    }

    const values  = {[RECOVERY_KNOBS[knob].leaves[0].path]: Number(heapMb)},
          context = {
              [`runtime.${target}.liveMemoryLimitBytes`] : limit,
              [`runtime.${target}.declaredHeapCeilingMb`]: ceiling
          };

    if (!validateKnobTransaction({knob, values, context}).valid) return refuse('outside-heap-bounds');

    return {
        status  : 'proposed',
        proposal: {
            diagnosisId   : diagnosis.diagnosisId,
            targetIdentity: {kind: 'compose-service', id: target},
            knob, values,
            validatedAgainst: {context, observedAt}
        }
    }
}
