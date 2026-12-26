/**
 * @module ai/services/github-workflow/shared/mergeReadinessChecks
 * @summary Pure check-context classification, workflow selection, required-set comparison, and
 * summary projection helpers for pull-request merge-readiness observations.
 *
 * Extracted from `PullRequestService.mjs` without altering any classification, fail-closed
 * unreadable-coordinate refusal, or digest-preserving summary semantics.
 */

const CHECK_RUN_CONCLUSIONS = Object.freeze(Object.assign(Object.create(null), {
    SUCCESS: 'success',
    SKIPPED: 'skipped',
    NEUTRAL: 'not-applicable'
}));

const STATUS_CONTEXT_STATES = Object.freeze(Object.assign(Object.create(null), {
    SUCCESS : 'success',
    EXPECTED: 'pending',
    PENDING : 'pending',
    ERROR   : 'failing',
    FAILURE : 'failing'
}));

const REQUIRED_STATE_PRIORITY = Object.freeze(['failing', 'pending', 'skipped', 'not-applicable', 'success']);

/**
 * @summary Creates an Error tagged with a machine-readable `code`.
 * @param {String} code    Machine-readable error code.
 * @param {String} message Diagnostic message.
 * @returns {Error}
 * @private
 */
function createCodedError(code, message) {
    return Object.assign(new Error(message), {code});
}

/**
 * @summary Normalizes one GitHub GraphQL status-check rollup node into a canonical check record.
 * @param {Object|null|undefined} node GraphQL `CheckRun` or `StatusContext` node.
 * @returns {Object} Normalized check context with deterministic `kind`, `name`, and `state`.
 */
export function classifyEmittedContext(node) {
    const base = {
        kind         : 'unknown',
        name         : null,
        integrationId: null,
        integration  : null,
        status       : null,
        conclusion   : null,
        state        : 'not-applicable',
        url          : null,
        workflow     : null
    };

    if (node?.__typename === 'CheckRun' && node.name) {
        const workflowRun = node.checkSuite?.workflowRun,
              state       = node.status !== 'COMPLETED'
                  ? 'pending'
                  : node.conclusion == null
                      ? 'not-applicable'
                      : CHECK_RUN_CONCLUSIONS[node.conclusion] ?? 'failing';

        return {
            ...base,
            kind         : 'check-run',
            name         : node.name,
            integrationId: node.checkSuite?.app?.databaseId ?? null,
            integration  : node.checkSuite?.app?.slug ?? null,
            status       : node.status,
            conclusion   : node.conclusion,
            state,
            url          : node.detailsUrl ?? null,
            workflow     : workflowRun ? {
                id          : workflowRun.workflow?.databaseId ?? null,
                name        : workflowRun.workflow?.name ?? null,
                resourcePath: workflowRun.workflow?.resourcePath ?? null,
                runId       : workflowRun.databaseId ?? null,
                runNumber   : workflowRun.runNumber ?? null,
                runAttempt  : workflowRun.runAttempt ?? null
            } : null
        };
    }

    if (node?.__typename === 'StatusContext' && node.context) {
        return {
            ...base,
            kind  : 'status-context',
            name  : node.context,
            status: node.state,
            state : STATUS_CONTEXT_STATES[node.state] ?? 'not-applicable',
            url   : node.targetUrl ?? null
        };
    }

    return base;
}

/**
 * @summary Keeps every job from the latest exact-head run of each GitHub Actions workflow.
 *
 * A commit rollup can retain check runs from multiple invocations of the same workflow. Comparing
 * those rows by check name is unsafe: unrelated workflows commonly expose the same generic job name
 * (for example `lint`). The workflow definition id is therefore the grouping authority; run number
 * and attempt form the newest-run coordinate, while run id distinguishes contradictory equal tuples.
 * Check runs without a workflow owner (external integrations and legacy status contexts) stay intact
 * and continue through the conservative required-context comparison. A GitHub Actions check without
 * complete workflow coordinates makes the whole selection unreadable: silently retaining or dropping
 * it could either manufacture a green result or erase a live failure.
 *
 * @param {Object[]} contexts Normalized exact-head rollup contexts.
 * @returns {{contexts: Object[], readable: Boolean}} Selected contexts and selection readability.
 */
export function selectLatestWorkflowContexts(contexts) {
    const latestByWorkflow     = new Map(),
          isGithubActionsCheck = ctx => ctx.kind === 'check-run' && ctx.integration === 'github-actions',
          compareCoordinates   = (left, right) => (left.runNumber - right.runNumber) || (left.runAttempt - right.runAttempt);
    let readable = true;

    for (const context of contexts) {
        if (!isGithubActionsCheck(context)) continue;

        const workflow = context.workflow;

        if (![workflow?.id, workflow?.runId, workflow?.runNumber, workflow?.runAttempt].every(Number.isInteger)) {
            readable = false;
            continue;
        }

        const current  = latestByWorkflow.get(workflow.id),
              ordering = current ? compareCoordinates(current, workflow) : 1;

        if (current && ordering === 0 && current.runId !== workflow.runId) {
            readable = false;
        } else if (!current || ordering < 0) {
            latestByWorkflow.set(workflow.id, workflow);
        }
    }

    const selected = contexts.filter(context => {
        const workflow = context.workflow;

        if (!isGithubActionsCheck(context) || !Number.isInteger(workflow?.id)) return true;

        const latest = latestByWorkflow.get(workflow.id);

        return workflow.runId === latest.runId &&
            workflow.runNumber === latest.runNumber &&
            workflow.runAttempt === latest.runAttempt;
    });

    return {contexts: selected, readable};
}

/**
 * @summary Parses deduplicated required status-check contexts from effective branch rules.
 * @param {Object[]} rules      Effective branch-rule objects returned by GitHub REST.
 * @param {Function} compareFn  Deterministic ordering comparator.
 * @returns {Array<{context: String, integrationId: Number|null}>}
 * @throws {Error} With `code: 'REQUIRED_SET_UNREADABLE'` when any rule or entry is malformed.
 */
export function parseRequiredContexts(rules, compareFn) {
    if (!Array.isArray(rules)) {
        throw createCodedError('REQUIRED_SET_UNREADABLE', 'Branch-rules response is not an array.');
    }

    const contexts = [];

    for (const rule of rules.filter(item => item?.type === 'required_status_checks')) {
        const required = rule?.parameters?.required_status_checks;

        if (!Array.isArray(required)) {
            throw createCodedError(
                'REQUIRED_SET_UNREADABLE',
                'A required_status_checks rule omitted its required_status_checks array.'
            );
        }

        for (const item of required) {
            const context       = typeof item?.context === 'string' ? item.context.trim() : '',
                  integrationId = item?.integration_id ?? null;

            if (!context || (integrationId !== null && !Number.isInteger(integrationId))) {
                throw createCodedError(
                    'REQUIRED_SET_UNREADABLE',
                    'A required status-check entry has a malformed context or integration_id.'
                );
            }

            contexts.push({context, integrationId});
        }
    }

    return [...new Map(contexts.map(item => [
        `${item.context}\u0000${item.integrationId ?? ''}`,
        item
    ])).values()].sort(compareFn);
}

/**
 * @summary Compares required branch-rule contexts against normalized emitted exact-head checks.
 * @param {Array<{context: String, integrationId: Number|null}>} requiredContexts Required checks.
 * @param {Object[]} emittedContexts Normalized emitted checks on head.
 * @returns {{requiredStates: Object[], emittedOnly: Object[]}}
 */
export function compareRequiredAndEmittedContexts(requiredContexts, emittedContexts) {
    const matchesRequired = (emitted, required) =>
        emitted.name === required.context &&
        (required.integrationId === null || emitted.integrationId === required.integrationId);

    const requiredStates = requiredContexts.map(required => {
        const matches = emittedContexts.filter(emitted => matchesRequired(emitted, required)),
              state   = matches.length
                  ? REQUIRED_STATE_PRIORITY.find(candidate => matches.some(item => item.state === candidate))
                  : 'absent-required';

        return {...required, state, emissions: matches};
    });
    const emittedOnly = emittedContexts.filter(emitted =>
        !requiredContexts.some(required => matchesRequired(emitted, required))
    );

    return {requiredStates, emittedOnly};
}

/**
 * @summary Folds the merge-readiness reply's per-check lists into one entry per emitted check.
 *
 * `emittedContexts`, `contextStates[].emissions` and `emittedOnly` carry the same check nodes, a
 * required check three times. The default reply names each check once, by name and state, in
 * `checks`; `detail: 'full'` skips this fold. `observationId` is digested before it runs, so it is
 * equal for both. A reply without `emittedContexts` (an unavailable verdict) passes through.
 * @param {Object} readiness The `buildMergeReadinessProjection` reply.
 * @returns {Object} The reply with `checks: {total, byState, failing, pending}` in place of the lists.
 */
export function summarizeMergeReadinessChecks(readiness) {
    if (!Array.isArray(readiness.emittedContexts)) return readiness;

    const {emittedContexts, emittedOnly, contextStates, ...rest} = readiness,
          byState                                                = {},
          namesIn                                                = state => emittedContexts.filter(context => context.state === state).map(context => context.name);

    for (const context of emittedContexts) {
        byState[context.state] = (byState[context.state] || 0) + 1;
    }

    return {
        ...rest,
        contextStates: contextStates.map(({emissions, ...requiredState}) => requiredState),
        checks       : {
            total  : emittedContexts.length,
            byState,
            failing: namesIn('failing'),
            pending: namesIn('pending')
        }
    };
}
