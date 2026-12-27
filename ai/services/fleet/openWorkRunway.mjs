/**
 * @module ai/services/fleet/openWorkRunway
 * @summary Read-only Fleet open-work adapter over the Engine's canonical cold-ready contributor runway
 * predicate (`neo.mjs/buildScripts/util/contributorStanding.mjs`).
 *
 * Keeps one source of truth for the six cold-ready clauses, repository stock ceilings, runner-pressure
 * holds, evidence-shelf-first replenishment, and observation falsifiers without introducing a second
 * heuristic, cron job, or read-side mutation path. Freshness bounds share {@link openWorkFreshness}
 * so stale or unavailable observations fail closed to hold or drain rather than surfacing a low-water
 * refill signal.
 */

import {
    COLD_READY_CONTRACT_VERSION,
    COLD_READY_EVIDENCE_SHELF,
    COLD_READY_MEANINGFUL_CANDIDATE_CHECKS,
    COLD_READY_RUNWAY_POLICY,
    evaluateColdReadyRunway,
    evaluateRunwayObservation,
    resolveColdReadyCandidates
} from 'neo.mjs/buildScripts/util/contributorStanding.mjs';
import {openWorkFreshness, STALE_AFTER_MS, UNAVAILABLE_AFTER_MS} from './openWorkFreshness.mjs';

export {
    COLD_READY_CONTRACT_VERSION,
    COLD_READY_EVIDENCE_SHELF,
    COLD_READY_MEANINGFUL_CANDIDATE_CHECKS,
    COLD_READY_RUNWAY_POLICY,
    evaluateColdReadyRunway,
    evaluateRunwayObservation,
    resolveColdReadyCandidates
};

/** @summary Repositories whose stock ceilings are measured and governed by the canonical runway read. */
export const DEFAULT_RUNWAY_REPOS = Object.freeze(['neomjs/neo']);

/** @summary Non-red open-issue warning threshold distinguishing green from orange capacity bands. */
export const RUNWAY_ORANGE_ISSUE_THRESHOLD = 40;

/** @summary Non-red open-PR warning threshold distinguishing green from orange capacity bands. */
export const RUNWAY_ORANGE_PR_THRESHOLD = 20;

/** @summary Single read-only GraphQL query observing live open-issue and open-PR counts for stock guards. */
export const RUNWAY_STOCK_QUERY = `
  query OpenWorkRunwayStock($owner: String!, $name: String!) {
    viewer { id }
    rateLimit {
      cost
      limit
      remaining
      resetAt
    }
    repository(owner: $owner, name: $name) {
      isPrivate
      openIssues: issues(states: OPEN) {
        totalCount
      }
      openPullRequests: pullRequests(states: OPEN) {
        totalCount
      }
    }
  }
`;

const
    ALLOWED_ACTIONS = new Set(['drain', 'hold', 'none', 'refill-from-evidence-shelf']),
    ALLOWED_BANDS   = new Set(['green', 'orange', 'red', 'unknown']),
    ALLOWED_SIGNALS = new Set(['drain-red', 'healthy', 'hold-runner-pressure', 'hold-unknown', 'low-water']),
    ALLOWED_STATES  = new Set(['complete', 'stale', 'unknown']),
    REPO_SLUG       = /^[\w.-]{1,100}\/[\w.-]{1,100}$/,
    MAX_NUMBERS     = 200,
    MAX_REASONS     = 50,
    MAX_REPAIRS     = 100,
    MAX_TEXT        = 200;

/**
 * @summary Classifies repository capacity into `red`, `orange`, `green`, or `unknown` from canonical stock and runner guards.
 * @param {Object} options
 * @param {Boolean} options.complete
 * @param {Object|null} options.stock
 * @param {Object|null} options.runner
 * @returns {'green'|'orange'|'red'|'unknown'}
 */
export function classifyRunwayBand({complete, stock, runner} = {}) {
    if (stock?.state === 'red') return 'red';
    if (!complete || stock?.state !== 'non-red' || runner?.state === 'unknown') return 'unknown';
    if (runner?.state === 'red') return 'orange';

    const
        issues = stock.openIssues,
        prs    = stock.openPullRequests;

    if ((Number.isInteger(issues) && issues >= RUNWAY_ORANGE_ISSUE_THRESHOLD) ||
        (Number.isInteger(prs) && prs >= RUNWAY_ORANGE_PR_THRESHOLD)) {
        return 'orange'
    }

    return 'green'
}

/**
 * @summary Reads live stock counts and evaluates the canonical Engine cold-ready runway for one repository.
 * Performs zero write operations and fails closed to `unknown` on transport, pagination, or missing-reader errors.
 * @param {Object} options
 * @param {String} [options.repository='neomjs/neo'] Target `owner/repo` slug.
 * @param {Function|null} options.query Authenticated GraphQL reader `(text, variables) => Promise<data>`.
 * @param {Function|null} options.rest Authenticated GitHub REST GET reader `(path) => Promise<Object>`.
 * @param {String|Number} [options.at] Evaluation timestamp.
 * @param {Object} [options.runner] Optional CI runner pressure telemetry.
 * @param {String|null} [options.policySince] 24-hour claim activation timestamp override.
 * @param {Set<String>|String[]} [options.privateRepositories] Optional private repository slugs.
 * @param {Map|Object} [options.referenceStates] Optional verified states for prose blocker references.
 * @param {Number} [options.maxSearchPages=10] Maximum REST search pages per curated label.
 * @param {Number} [options.batchSize=20] GraphQL candidate enrichment batch size.
 * @param {Number} [options.perPage=50] REST search page size.
 * @param {Object|null} [options.logger=null] Optional logger supporting `.warning(msg)`.
 * @returns {Promise<Object>} Canonical `ColdReadyRunwayResult` from `contributorStanding.mjs`.
 */
export async function readCanonicalRunway({
    repository = DEFAULT_RUNWAY_REPOS[0],
    query,
    rest,
    at,
    runner,
    policySince,
    privateRepositories,
    referenceStates,
    maxSearchPages = 10,
    batchSize      = 20,
    perPage        = 50,
    logger         = null
} = {}) {
    const
        slug  = typeof repository === 'string' ? repository.trim() : '',
        parts = REPO_SLUG.test(slug) ? slug.split('/') : [],
        fail  = extra => evaluateColdReadyRunway({
            at,
            complete  : false,
            issues    : [],
            repository: slug || DEFAULT_RUNWAY_REPOS[0],
            runner,
            ...(policySince !== undefined ? {policySince} : {}),
            ...(privateRepositories !== undefined ? {privateRepositories} : {}),
            ...(referenceStates !== undefined ? {referenceStates} : {}),
            ...extra
        });

    if (parts.length !== 2) {
        return fail({unknownReasons: ['invalid-repository']})
    }

    if (typeof query !== 'function' || typeof rest !== 'function') {
        return fail({unknownReasons: ['runway-reader-unavailable']})
    }

    const [owner, repo] = parts;
    let stock;

    try {
        const
            data      = await query(RUNWAY_STOCK_QUERY, {owner, name: repo}),
            repoNode  = data?.repository,
            issuesCnt = repoNode?.openIssues?.totalCount,
            prsCnt    = repoNode?.openPullRequests?.totalCount;

        stock = Number.isInteger(issuesCnt) && issuesCnt >= 0 && Number.isInteger(prsCnt) && prsCnt >= 0
            ? {openIssues: issuesCnt, openPullRequests: prsCnt}
            : {incomplete: true}
    } catch (error) {
        stock = {error: String(error?.message ?? error)}
    }

    try {
        return await resolveColdReadyCandidates({
            at,
            batchSize,
            github: {
                graphql: (text, variables) => query(text, variables)
            },
            logger,
            maxSearchPages,
            owner,
            perPage,
            ...(policySince !== undefined ? {policySince} : {}),
            ...(privateRepositories !== undefined ? {privateRepositories} : {}),
            ...(referenceStates !== undefined ? {referenceStates} : {}),
            repo,
            runner,
            search: (q, pageSize, page = 1) => rest(
                `/search/issues?q=${encodeURIComponent(q)}&per_page=${encodeURIComponent(pageSize)}&page=${encodeURIComponent(page)}`
            ),
            stock
        })
    } catch (error) {
        return fail({readError: error, stock})
    }
}

/**
 * @summary Builds the producer pulse hook that reads the first tracked runway repository inside the
 * existing open-work pulse without starting a second scheduler or mutating GitHub.
 * @param {Object} [options]
 * @param {String[]} [options.repos=DEFAULT_RUNWAY_REPOS] Governed runway repositories, in priority order.
 * @param {Function|Object} [options.runner] Optional runner telemetry value or `({repository, at}) => runner`.
 * @param {String|null} [options.policySince]
 * @param {Set<String>|String[]} [options.privateRepositories]
 * @param {Map|Object} [options.referenceStates]
 * @param {Number} [options.maxSearchPages=10]
 * @param {Number} [options.batchSize=20]
 * @param {Number} [options.perPage=50]
 * @param {Object|null} [options.logger=null]
 * @returns {Function} `({slugs, reader, at}) => Promise<Object|undefined>`
 */
export function createRunwayPulseReader({
    repos               = DEFAULT_RUNWAY_REPOS,
    runner,
    policySince,
    privateRepositories,
    referenceStates,
    maxSearchPages      = 10,
    batchSize           = 20,
    perPage             = 50,
    logger              = null
} = {}) {
    const
        governed = (Array.isArray(repos) ? repos : DEFAULT_RUNWAY_REPOS)
            .filter(slug => typeof slug === 'string' && REPO_SLUG.test(slug.trim()))
            .map(slug => slug.trim()),
        governedLower = new Map(governed.map(slug => [slug.toLowerCase(), slug]));

    return async ({slugs = [], reader, at} = {}) => {
        const target = slugs
            .map(slug => typeof slug === 'string' ? governedLower.get(slug.trim().toLowerCase()) : null)
            .find(Boolean);

        if (!target) return undefined;

        const resolvedRunner = typeof runner === 'function'
            ? await runner({repository: target, at})
            : runner;

        return readCanonicalRunway({
            repository: target,
            query     : reader?.query ?? null,
            rest      : reader?.rest ?? null,
            at,
            runner    : resolvedRunner,
            policySince,
            privateRepositories,
            referenceStates,
            maxSearchPages,
            batchSize,
            perPage,
            logger
        })
    }
}

/**
 * @summary Builds a fail-closed runway summary when an observation is missing, stale, or unavailable.
 * @param {Object} options
 * @param {String} options.repository
 * @param {String|null} options.observedAt
 * @param {'stale'|'unknown'} options.state
 * @param {Object|null} options.stock
 * @param {Object|null} options.runner
 * @param {String[]} options.reasons
 * @param {Object|null} options.deduplication
 * @param {Object[]} options.proseBlockerRepairs
 * @param {Object|null} options.observation
 * @returns {Object}
 * @private
 */
function failClosedSummary({
    repository,
    observedAt,
    state,
    stock,
    runner,
    reasons,
    deduplication,
    proseBlockerRepairs,
    observation
}) {
    const
        redStock  = stock?.state === 'red',
        shelf     = COLD_READY_EVIDENCE_SHELF,
        uniq      = [...new Set(reasons.filter(r => typeof r === 'string' && r.length > 0))].slice(0, MAX_REASONS),
        stockView = stock ?? {
            headroomIssues           : 0,
            maxOpenIssues            : COLD_READY_RUNWAY_POLICY.maxOpenIssues,
            maxOpenPullRequests      : COLD_READY_RUNWAY_POLICY.maxOpenPullRequests,
            openIssues               : null,
            openPullRequests         : null,
            projectedOpenIssues      : null,
            projectedOpenPullRequests: null,
            redReasons               : ['stock-telemetry-unavailable'],
            state                    : 'unknown'
        },
        runnerView = runner ?? {
            maxMedianMinutes: COLD_READY_RUNWAY_POLICY.maxRunnerMedianMinutes,
            medianMinutes   : null,
            reasons         : [],
            state           : 'not-evaluated'
        };

    return {
        contractVersion   : COLD_READY_CONTRACT_VERSION,
        repository,
        observedAt,
        state,
        complete          : false,
        band              : redStock ? 'red' : 'unknown',
        readyCount        : null,
        readyNumbers      : [],
        verifiedReadyCount: 0,
        stock             : stockView,
        runner            : runnerView,
        runway            : {
            action                          : redStock ? 'drain' : 'hold',
            belowLowWater                   : null,
            capacityAllowsRefill            : false,
            captureShelfOnRed               : redStock ? shelf : null,
            evidenceShelf                   : shelf,
            evidenceShelfFirst              : false,
            isQuota                         : false,
            lowWater                        : null,
            lowWaterThreshold               : COLD_READY_RUNWAY_POLICY.lowWaterThreshold,
            meaningfulCandidateChecks       : [...COLD_READY_MEANINGFUL_CANDIDATE_CHECKS],
            needsRefill                     : false,
            promoteOnlyThroughExplicitTriage: true,
            reasons                         : uniq,
            recommendedRefillRange          : {max: 0, min: 0},
            signal                          : redStock ? 'drain-red' : 'hold-unknown',
            targetMax                       : COLD_READY_RUNWAY_POLICY.targetMax,
            targetMin                       : COLD_READY_RUNWAY_POLICY.targetMin
        },
        deduplication      : deduplication ?? {distinctCount: 0, duplicateCount: 0, rawCount: 0},
        proseBlockerRepairs: Array.isArray(proseBlockerRepairs) ? proseBlockerRepairs.slice(0, MAX_REPAIRS) : [],
        unknownReasons     : uniq,
        ...(observation ? {observation} : {})
    }
}

/**
 * @summary Re-evaluates a runway payload's observed completeness, ready list, stock counts, and runner
 * telemetry through the Engine's canonical {@link evaluateColdReadyRunway} so policy authority remains
 * solely in `contributorStanding.mjs` and contradictory retained advice cannot survive copy or projection.
 * @param {Object} raw
 * @returns {{expected: Object|null, band: String, error: String|null}}
 * @private
 */
function verifyRunwayCoherence(raw) {
    if (typeof raw.complete !== 'boolean') {
        return {expected: null, band: 'unknown', error: 'runway.complete must be a boolean'}
    }

    if ((raw.state === 'complete') !== raw.complete) {
        return {expected: null, band: 'unknown', error: `runway.state '${raw.state}' contradicts runway.complete=${raw.complete}`}
    }

    const
        repository = raw.repository,
        evalAt     = raw.observedAt ?? '1970-01-01T00:00:00.000Z';

    let issues = [];

    if (raw.complete) {
        if (!Number.isInteger(raw.readyCount) || raw.readyCount < 0) {
            return {expected: null, band: 'unknown', error: 'runway.readyCount must be a non-negative integer when complete'}
        }

        if (!Array.isArray(raw.readyNumbers) || raw.readyNumbers.length !== raw.readyCount) {
            return {expected: null, band: 'unknown', error: 'runway.readyNumbers length must match runway.readyCount when complete'}
        }

        if (new Set(raw.readyNumbers).size !== raw.readyNumbers.length) {
            return {expected: null, band: 'unknown', error: 'runway.readyNumbers must not contain duplicates'}
        }

        issues = raw.readyNumbers.map(number => ({
            assignees       : [],
            blockedBy       : [],
            blocking        : [],
            body            : '',
            comments        : [],
            created_at      : evalAt,
            events          : [],
            id              : number,
            isPrivate       : false,
            labels          : [{name: 'good first issue'}, {name: 'help wanted'}],
            number,
            openPullRequests: [],
            repository,
            state           : 'open',
            user            : {id: 1, login: 'neo-open-work', type: 'User'}
        }))
    } else if (raw.readyCount !== null) {
        return {expected: null, band: 'unknown', error: 'runway.readyCount must be null when runway is not complete'}
    }

    const
        stockRaw   = raw.stock,
        stockValid = Number.isInteger(stockRaw.openIssues) && stockRaw.openIssues >= 0 &&
            Number.isInteger(stockRaw.openPullRequests) && stockRaw.openPullRequests >= 0,
        stockInput  = stockValid
            ? {openIssues: stockRaw.openIssues, openPullRequests: stockRaw.openPullRequests}
            : {incomplete: true},
        runnerRaw   = raw.runner,
        runnerNum   = typeof runnerRaw.medianMinutes === 'number' && Number.isFinite(runnerRaw.medianMinutes) && runnerRaw.medianMinutes >= 0,
        runnerInput = runnerRaw.state === 'not-evaluated' && (runnerRaw.medianMinutes === null || runnerRaw.medianMinutes === undefined)
            ? undefined
            : runnerNum
                ? {
                    medianMinutes: runnerRaw.medianMinutes,
                    ...(Number.isInteger(runnerRaw.sampleSize) && runnerRaw.sampleSize >= 0 ? {sampleSize: runnerRaw.sampleSize} : {}),
                    ...(typeof runnerRaw.window === 'string' && runnerRaw.window ? {window: runnerRaw.window} : {}),
                    ...(Number.isInteger(runnerRaw.supersededRuns) && runnerRaw.supersededRuns >= 0 ? {supersededRuns: runnerRaw.supersededRuns} : {}),
                    ...(typeof runnerRaw.jobMinutes === 'number' && Number.isFinite(runnerRaw.jobMinutes) ? {jobMinutes: runnerRaw.jobMinutes} : {})
                }
                : {incomplete: true};

    const
        expected = evaluateColdReadyRunway({
            at            : evalAt,
            complete      : raw.complete,
            issues,
            repository,
            runner        : runnerInput,
            stock         : stockInput,
            unknownReasons: Array.isArray(raw.unknownReasons) ? raw.unknownReasons : []
        }),
        expectedBand = classifyRunwayBand({complete: expected.complete, stock: expected.stock, runner: expected.runner});

    if (raw.complete && expected.readyCount !== raw.readyCount) {
        return {expected, band: expectedBand, error: `runway.readyCount (${raw.readyCount}) contradicts canonical Engine evaluation (${expected.readyCount})`}
    }

    if (stockRaw.state !== expected.stock.state) {
        return {expected, band: expectedBand, error: `runway.stock.state '${stockRaw.state}' contradicts observed stock counts (expected '${expected.stock.state}')`}
    }

    if (stockRaw.headroomIssues !== undefined && stockRaw.headroomIssues !== expected.stock.headroomIssues) {
        return {expected, band: expectedBand, error: `runway.stock.headroomIssues (${stockRaw.headroomIssues}) contradicts Engine stock guard (${expected.stock.headroomIssues})`}
    }

    if (stockRaw.projectedOpenIssues !== undefined && stockRaw.projectedOpenIssues !== expected.stock.projectedOpenIssues) {
        return {expected, band: expectedBand, error: `runway.stock.projectedOpenIssues (${stockRaw.projectedOpenIssues}) contradicts Engine stock guard (${expected.stock.projectedOpenIssues})`}
    }

    if (stockRaw.projectedOpenPullRequests !== undefined && stockRaw.projectedOpenPullRequests !== expected.stock.projectedOpenPullRequests) {
        return {expected, band: expectedBand, error: `runway.stock.projectedOpenPullRequests (${stockRaw.projectedOpenPullRequests}) contradicts Engine stock guard (${expected.stock.projectedOpenPullRequests})`}
    }

    if (runnerRaw.state !== expected.runner.state) {
        return {expected, band: expectedBand, error: `runway.runner.state '${runnerRaw.state}' contradicts observed runner telemetry (expected '${expected.runner.state}')`}
    }

    if (raw.band !== undefined && raw.band !== expectedBand) {
        return {expected, band: expectedBand, error: `runway.band '${raw.band}' contradicts Engine capacity band '${expectedBand}'`}
    }

    const
        advice         = raw.runway,
        expectedAdvice = expected.runway,
        allowedSignals = !expected.complete && expected.stock.state === 'red'
            ? new Set(['drain-red', 'hold-unknown'])
            : new Set([expectedAdvice.signal]);

    if (!allowedSignals.has(advice.signal)) {
        return {expected, band: expectedBand, error: `runway.runway.signal '${advice.signal}' contradicts Engine evaluation '${expectedAdvice.signal}'`}
    }

    if (advice.action !== expectedAdvice.action) {
        return {expected, band: expectedBand, error: `runway.runway.action '${advice.action}' contradicts Engine evaluation '${expectedAdvice.action}'`}
    }

    if (advice.needsRefill !== expectedAdvice.needsRefill) {
        return {expected, band: expectedBand, error: `runway.runway.needsRefill (${advice.needsRefill}) contradicts Engine evaluation (${expectedAdvice.needsRefill})`}
    }

    if (advice.lowWater !== expectedAdvice.lowWater) {
        return {expected, band: expectedBand, error: `runway.runway.lowWater (${advice.lowWater}) contradicts Engine evaluation (${expectedAdvice.lowWater})`}
    }

    if (advice.belowLowWater !== undefined && advice.belowLowWater !== expectedAdvice.belowLowWater) {
        return {expected, band: expectedBand, error: `runway.runway.belowLowWater (${advice.belowLowWater}) contradicts Engine evaluation (${expectedAdvice.belowLowWater})`}
    }

    if (advice.capacityAllowsRefill !== undefined && advice.capacityAllowsRefill !== expectedAdvice.capacityAllowsRefill) {
        return {expected, band: expectedBand, error: `runway.runway.capacityAllowsRefill (${advice.capacityAllowsRefill}) contradicts Engine evaluation (${expectedAdvice.capacityAllowsRefill})`}
    }

    if (advice.evidenceShelfFirst !== undefined && advice.evidenceShelfFirst !== expectedAdvice.evidenceShelfFirst) {
        return {expected, band: expectedBand, error: `runway.runway.evidenceShelfFirst (${advice.evidenceShelfFirst}) contradicts Engine evaluation (${expectedAdvice.evidenceShelfFirst})`}
    }

    if (advice.isQuota === true) {
        return {expected, band: expectedBand, error: 'runway.runway.isQuota must be false'}
    }

    if (advice.recommendedRefillRange !== undefined && (
        advice.recommendedRefillRange?.min !== expectedAdvice.recommendedRefillRange.min ||
        advice.recommendedRefillRange?.max !== expectedAdvice.recommendedRefillRange.max
    )) {
        return {expected, band: expectedBand, error: 'runway.runway.recommendedRefillRange contradicts Engine evaluation'}
    }

    return {expected, band: expectedBand, error: null}
}

/**
 * @summary Projects a raw canonical Engine runway result (or retained summary) into the compact,
 * freshness-guarded Fleet open-work runway envelope. Stale, unavailable, or internally contradictory
 * observations never emit a low-water refill cue; they downgrade to drain (when stock is red) or hold-unknown.
 * @param {Object|null} raw Raw `evaluateColdReadyRunway` output or retained summary.
 * @param {Object} [options]
 * @param {Number} [options.now=Date.now()] Current clock in epoch ms.
 * @param {Number} [options.staleAfterMs=STALE_AFTER_MS]
 * @param {Number} [options.unavailableAfterMs=UNAVAILABLE_AFTER_MS]
 * @param {'ok'|'stale'|'unavailable'} [options.producerState='ok'] Enclosing open-work envelope state.
 * @param {Object|null} [options.observation=null] Optional post-deployment observation inputs or verdict.
 * @returns {Object} Bounded Fleet runway projection.
 */
export function projectRunwaySummary(raw, {
    now                = Date.now(),
    staleAfterMs       = STALE_AFTER_MS,
    unavailableAfterMs = UNAVAILABLE_AFTER_MS,
    producerState      = 'ok',
    observation        = null
} = {}) {
    const resolvedObservation = observation
        ? (observation.contractVersion === COLD_READY_CONTRACT_VERSION && typeof observation.status === 'string'
            ? structuredClone(observation)
            : evaluateRunwayObservation(observation))
        : (raw?.observation && raw.observation.contractVersion === COLD_READY_CONTRACT_VERSION
            ? structuredClone(raw.observation)
            : null);

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return failClosedSummary({
            repository         : DEFAULT_RUNWAY_REPOS[0],
            observedAt         : null,
            state              : 'unknown',
            stock              : null,
            runner             : null,
            reasons            : ['runway-observation-unavailable'],
            deduplication      : null,
            proseBlockerRepairs: [],
            observation        : resolvedObservation
        })
    }

    const
        repository = typeof raw.repository === 'string' && REPO_SLUG.test(raw.repository)
            ? raw.repository
            : DEFAULT_RUNWAY_REPOS[0],
        observedAt = typeof raw.observedAt === 'string' && Number.isFinite(Date.parse(raw.observedAt))
            ? raw.observedAt
            : null,
        freshness  = openWorkFreshness(observedAt, {now, staleAfterMs, unavailableAfterMs}),
        baseReasons = [
            ...(Array.isArray(raw.unknownReasons) ? raw.unknownReasons : []),
            ...(Array.isArray(raw.runway?.reasons) ? raw.runway.reasons : [])
        ];

    if (producerState === 'unavailable' || freshness === 'unavailable') {
        return failClosedSummary({
            repository,
            observedAt,
            state              : 'unknown',
            stock              : null,
            runner             : null,
            reasons            : ['runway-observation-unavailable', ...baseReasons],
            deduplication      : raw.deduplication ?? null,
            proseBlockerRepairs: raw.proseBlockerRepairs ?? [],
            observation        : resolvedObservation
        })
    }

    if (producerState === 'stale' || freshness === 'stale' || raw.state === 'stale') {
        const
            stockValid = raw.stock && typeof raw.stock === 'object' &&
                Number.isInteger(raw.stock.openIssues) && raw.stock.openIssues >= 0 &&
                Number.isInteger(raw.stock.openPullRequests) && raw.stock.openPullRequests >= 0,
            verified   = evaluateColdReadyRunway({
                at      : observedAt ?? '1970-01-01T00:00:00.000Z',
                complete: false,
                issues  : [],
                repository,
                stock   : stockValid
                    ? {openIssues: raw.stock.openIssues, openPullRequests: raw.stock.openPullRequests}
                    : {incomplete: true}
            });

        return failClosedSummary({
            repository,
            observedAt,
            state              : 'stale',
            stock              : verified.stock,
            runner             : raw.runner ? structuredClone(raw.runner) : null,
            reasons            : ['runway-observation-stale', ...baseReasons],
            deduplication      : raw.deduplication ? structuredClone(raw.deduplication) : null,
            proseBlockerRepairs: Array.isArray(raw.proseBlockerRepairs) ? structuredClone(raw.proseBlockerRepairs) : [],
            observation        : resolvedObservation
        })
    }

    const
        complete = raw.complete === true && raw.state === 'complete',
        numbers  = Array.isArray(raw.readyNumbers)
            ? raw.readyNumbers.filter(n => Number.isInteger(n) && n > 0).slice(0, MAX_NUMBERS)
            : [],
        repairs  = Array.isArray(raw.proseBlockerRepairs)
            ? raw.proseBlockerRepairs.slice(0, MAX_REPAIRS).map(entry => ({
                number       : entry.number,
                proseBlockers: Array.isArray(entry.proseBlockers)
                    ? entry.proseBlockers.slice(0, 20).map(b => ({
                        number    : b.number,
                        phrase    : typeof b.phrase === 'string' ? b.phrase.slice(0, 80) : '',
                        ref       : typeof b.ref === 'string' ? b.ref.slice(0, 120) : '',
                        repository: typeof b.repository === 'string' ? b.repository.slice(0, 120) : null
                    }))
                    : []
            }))
            : [],
        runwayBlock = raw.runway && typeof raw.runway === 'object' ? structuredClone(raw.runway) : null;

    if (!runwayBlock || !ALLOWED_SIGNALS.has(runwayBlock.signal) || !ALLOWED_ACTIONS.has(runwayBlock.action) ||
        !raw.stock || typeof raw.stock !== 'object' || !raw.runner || typeof raw.runner !== 'object') {
        return failClosedSummary({
            repository,
            observedAt,
            state              : 'unknown',
            stock              : raw.stock ? structuredClone(raw.stock) : null,
            runner             : raw.runner ? structuredClone(raw.runner) : null,
            reasons            : ['malformed-runway-projection', ...baseReasons],
            deduplication      : raw.deduplication ? structuredClone(raw.deduplication) : null,
            proseBlockerRepairs: repairs,
            observation        : resolvedObservation
        })
    }

    const coherence = verifyRunwayCoherence({...raw, repository, observedAt});

    if (coherence.error) {
        return failClosedSummary({
            repository,
            observedAt,
            state              : 'unknown',
            stock              : coherence.expected?.stock ?? null,
            runner             : coherence.expected?.runner ?? null,
            reasons            : ['inconsistent-runway-projection', ...baseReasons],
            deduplication      : raw.deduplication ? structuredClone(raw.deduplication) : null,
            proseBlockerRepairs: repairs,
            observation        : resolvedObservation
        })
    }

    const band = coherence.band;

    return {
        contractVersion   : COLD_READY_CONTRACT_VERSION,
        repository,
        observedAt,
        state             : complete ? 'complete' : 'unknown',
        complete,
        band,
        readyCount        : complete && Number.isInteger(raw.readyCount) ? raw.readyCount : null,
        readyNumbers      : complete ? numbers : [],
        verifiedReadyCount: Number.isInteger(raw.verifiedReadyCount) ? raw.verifiedReadyCount : numbers.length,
        stock             : structuredClone(raw.stock),
        runner            : structuredClone(raw.runner),
        runway            : {
            ...runwayBlock,
            isQuota: false,
            reasons: Array.isArray(runwayBlock.reasons)
                ? runwayBlock.reasons.filter(r => typeof r === 'string').map(r => r.slice(0, MAX_TEXT)).slice(0, MAX_REASONS)
                : []
        },
        deduplication      : raw.deduplication ? structuredClone(raw.deduplication) : {distinctCount: 0, duplicateCount: 0, rawCount: 0},
        proseBlockerRepairs: repairs,
        unknownReasons     : Array.isArray(raw.unknownReasons)
            ? raw.unknownReasons.filter(r => typeof r === 'string').map(r => r.slice(0, MAX_TEXT)).slice(0, MAX_REASONS)
            : [],
        ...(resolvedObservation ? {observation: resolvedObservation} : {})
    }
}

/**
 * @summary Validates and sanitizes an optional runway block for `publish_open_work_copy` / `openWorkCopyStore`.
 * Returns `{runway: null}` when absent, `{runway}` when valid, or `{error}` when malformed.
 * @param {*} raw
 * @returns {{runway?: Object|null, error?: String}}
 */
export function sanitizeRunwayForCopy(raw) {
    if (raw === undefined || raw === null) {
        return {runway: null}
    }

    if (typeof raw !== 'object' || Array.isArray(raw)) {
        return {error: 'runway must be an object or null'}
    }

    if (raw.contractVersion !== COLD_READY_CONTRACT_VERSION) {
        return {error: `runway.contractVersion must be ${COLD_READY_CONTRACT_VERSION}`}
    }

    if (typeof raw.repository !== 'string' || !REPO_SLUG.test(raw.repository)) {
        return {error: 'runway.repository must be an owner/repo slug'}
    }

    if (raw.observedAt !== null && (typeof raw.observedAt !== 'string' || !Number.isFinite(Date.parse(raw.observedAt)))) {
        return {error: 'runway.observedAt must be an ISO time or null'}
    }

    if (!ALLOWED_STATES.has(raw.state)) {
        return {error: 'runway.state must be complete, stale, or unknown'}
    }

    if (raw.band !== undefined && !ALLOWED_BANDS.has(raw.band)) {
        return {error: 'runway.band must be green, orange, red, or unknown'}
    }

    if (!raw.runway || typeof raw.runway !== 'object' || !ALLOWED_SIGNALS.has(raw.runway.signal) || !ALLOWED_ACTIONS.has(raw.runway.action)) {
        return {error: 'runway.runway must carry a valid signal and action'}
    }

    if (!raw.stock || typeof raw.stock !== 'object' || !raw.runner || typeof raw.runner !== 'object') {
        return {error: 'runway must carry stock and runner guard blocks'}
    }

    if (raw.readyCount !== null && (!Number.isInteger(raw.readyCount) || raw.readyCount < 0)) {
        return {error: 'runway.readyCount must be a non-negative integer or null'}
    }

    if (!Array.isArray(raw.readyNumbers) || raw.readyNumbers.length > MAX_NUMBERS ||
        raw.readyNumbers.some(n => !Number.isInteger(n) || n < 1)) {
        return {error: `runway.readyNumbers must be at most ${MAX_NUMBERS} positive integers`}
    }

    const coherence = verifyRunwayCoherence(raw);

    if (coherence.error) {
        return {error: coherence.error}
    }

    return {runway: structuredClone(raw)}
}
