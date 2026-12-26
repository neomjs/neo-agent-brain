import {exec, execFile} from 'child_process';
import {createHash}     from 'crypto';
import path             from 'path';
import {promisify}      from 'util';
import Base             from 'neo.mjs/src/core/Base.mjs';
import {
    BUDGET_BYPASS,
    BUDGET_MANAGED,
    BUDGET_OVERRIDE,
    COMMENTED_CLOSURE,
    demandedActionItems,
    DROP_SUPERSEDE_FIELDS,
    DROP_SUPERSEDE_KINDS,
    isMicroDelta,
    metricMisses,
    ORIGIN_SESSION,
    plainWordsMissing,
    PREMISE_ANCHORS,
    REMEDIES,
    resolveActivation,
    REVIEW_TEMPLATES,
    reviewShape,
    ROUND_2_FINAL_METRICS_HEADING,
    ROUND_2_H1,
    ROUND_2_MICRO_EXEMPTION,
    ROUND_2_ROW,
    ROUND_2_VERBS,
    round2DeclaredStatus,
    round2Incoherence,
    SKELETON_ANCHORS,
    templateMisses,
    unfencedLines,
    unroutedDefect
} from 'neo-agent-skills/pr-review-policy';
import GraphqlService                            from './GraphqlService.mjs';
import aiConfig                                  from '../../mcp/server/github-workflow/config.mjs';
import logger                                    from '../../mcp/server/github-workflow/logger.mjs';
import {validateMergeReady}                      from '../../scripts/lifecycle/validateMergeReady.mjs';
import {readMergeHoldComments, resolveMergeHold} from './shared/mergeHoldTokens.mjs';
import {
    createTenantFamilyResolver,
    normalizeFamilyActor,
    parseBoundSelfIdKey,
    readTenantFamilyRosterSource
} from '../graph/tenantFamilyRoster.mjs';
import {
    buildFamilyReviewSummaryPr,
    extractOutsideSnapshotEvidence,
    resolveMergeReadinessCrossFamilyVerdict
} from './outsideRepairEvidence.mjs';
import {
    ADD_PULL_REQUEST_REVIEW,
    buildIssueStatesQuery,
    GET_PULL_REQUEST_ID,
    GET_PULL_REQUEST_REVIEW,
    UPDATE_PULL_REQUEST_REVIEW
}                                              from './queries/mutations.mjs';
import {
    buildPullRequestsWithBeliefQuery,
    FETCH_FAMILY_REVIEW_SUMMARIES,
    FETCH_PULL_REQUESTS,
    GET_AUTHENTICATED_VIEWER,
    GET_CONVERSATION,
    GET_ISSUE_COMPETING_PULL_REQUESTS,
    GET_MERGE_READINESS
} from './queries/pullRequestQueries.mjs';
import {readApproverFacts, resolveApproverMerge}                                          from './shared/approverMerge.mjs';
import {buildHeadShaRequiredReceipt, executeApproverMerge, parsePullRequestBranchContext} from './shared/approverMergeExecution.mjs';
import {applyCommentSelector, hasCommentSelector}                                         from './shared/commentSelector.mjs';
import {projectConversationTrust}                                                         from './shared/conversationTrust.mjs';
import {
    classifyEmittedContext,
    compareRequiredAndEmittedContexts,
    parseRequiredContexts,
    selectLatestWorkflowContexts,
    summarizeMergeReadinessChecks
} from './shared/mergeReadinessChecks.mjs';
import {
    preflightManagePrReviewDebt,
    scanArchitectureDebtRoutes,
    verifyArchitectureDebtRoutes,
    verifyUpdatePrReviewDebt
} from './shared/prReviewArchitectureDebt.mjs';
import {resolveRepositoryTarget} from './shared/repositoryTarget.mjs';
import nullIfNotFound            from './shared/nullIfNotFound.mjs';

const execAsync                        = promisify(exec);
const execFileAsync                    = promisify(execFile);
const ACKNOWLEDGED_RC_ADDRESSED_PREFIX = 'addressed-by-';
const ACKNOWLEDGED_RC_EVIDENCE_PREFIX  = 'superior-evidence:';
const OVERRIDE_AUDIT_FIELDS            = [
    ['reason', 'overrideReason'],
    ['submitted-request-changes', 'submittedRequestChanges'],
    ['ordinary-limit', 'ordinaryLimit'],
    ['activated-at', 'activatedAt']
];
const MANAGED_AUDIT_FIELDS = [
    ['outcome', 'outcome'],
    ['ordinary-limit', 'ordinaryLimit'],
    ['activation-issue', 'activationIssueNumber'],
    ['activation-pr', 'activationPullRequestNumber'],
    ['activated-at', 'activatedAt']
];
const REVIEW_BUDGET_AUDIT_FIELDS = [
    ...new Set([...MANAGED_AUDIT_FIELDS, ...OVERRIDE_AUDIT_FIELDS].map(([label]) => label))
];

const MERGE_READINESS_PROJECTION             = 'merge-readiness';
const MERGE_READINESS_SCHEMA_VERSION         = 'neo.merge-readiness/v1';
const MERGE_READINESS_RULES_PAGE_SIZE        = 100;
const MERGE_READINESS_RULES_MAX_PAGES        = 10;
const MAX_BELIEVED_OPEN                      = 100;
const REVIEW_ADMISSION_MERGEABILITY_ATTEMPTS = 4;
const REVIEW_ADMISSION_MERGEABILITY_DELAY_MS = 250;
const PR_REVIEW_SKILL_PATH                   = '.agents/skills/pr-review/SKILL.md';
const KNOWN_REVIEW_STATES                    = ['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];

/**
 * @summary Stable canonical ordering comparator based on deterministic serialization.
 * @param {*} a First value.
 * @param {*} b Second value.
 * @returns {Number}
 */
function compareStable(a, b) {
    return stableStringify(a).localeCompare(stableStringify(b));
}

/**
 * @summary Builds a structured service error envelope with optional extra fields.
 * @param {String} code    Machine-readable error code.
 * @param {String} error   Short error title.
 * @param {String} message Actionable diagnostic message.
 * @param {Object} [extra] Optional extra payload fields.
 * @returns {Object}
 */
function failEnvelope(code, error, message, extra) {
    return extra ? {error, message, code, ...extra} : {error, message, code};
}

/**
 * @summary Builds a structured Bad Request error envelope.
 * @param {String} message Diagnostic message.
 * @param {String} [code='INVALID_ARGUMENTS'] Machine-readable error code.
 * @param {Object} [extra] Optional extra payload fields.
 * @returns {Object}
 */
function badRequest(message, code = 'INVALID_ARGUMENTS', extra) {
    return failEnvelope(code, 'Bad Request', message, extra);
}

/**
 * @summary Builds a structured Not Found error envelope.
 * @param {String} message Diagnostic message.
 * @param {String} code    Machine-readable error code.
 * @returns {Object}
 */
function notFound(message, code) {
    return failEnvelope(code, 'Not Found', message);
}

/**
 * @summary Builds a structured GraphQL API failure envelope.
 * @param {String} message Error message.
 * @param {String} [code='GRAPHQL_API_ERROR'] Machine-readable error code.
 * @returns {Object}
 */
function graphqlError(message, code = 'GRAPHQL_API_ERROR') {
    return failEnvelope(code, 'GraphQL API request failed', message);
}

/**
 * @summary Builds a structured PR review template validation failure envelope.
 * @param {String|String[]} message Message string or lines joined with newlines.
 * @param {Object}          [extra] Optional extra payload fields.
 * @returns {Object}
 */
function templateFailure(message, extra) {
    return failEnvelope(
        'PR_REVIEW_TEMPLATE_VALIDATION_FAILED',
        'PR Review Template Validation Failed',
        Array.isArray(message) ? message.join('\n') : message,
        extra
    );
}

/**
 * @summary Resolves an optional repository target against the live AiConfig default owner/repo.
 * @param {String} [repo] Optional bare name or `owner/name` repository target.
 * @returns {Object} Resolved repository target or structured error.
 */
function resolveTarget(repo) {
    return resolveRepositoryTarget(repo, {owner: aiConfig.owner, repo: aiConfig.repo});
}

/**
 * @summary Reads the tenant family source and builds a temporal family resolver for one operation.
 * @param {Object}             options
 * @param {Function|undefined} options.readFamilySource Optional injected family source reader.
 * @param {Object}             options.viewer           Authenticated forge viewer.
 * @param {String}             options.providerBaseUrl  Captured forge provider base URL.
 * @param {String}             options.observedAt       ISO timestamp for temporal resolution.
 * @returns {Promise<Object>} Qualified temporal family resolver.
 */
async function createOperationFamilyResolver({readFamilySource, viewer, providerBaseUrl, observedAt}) {
    let source;

    try {
        source = typeof readFamilySource === 'function'
            ? await readFamilySource(viewer)
            : readTenantFamilyRosterSource({aiConfig});
    } catch {
        source = {state: 'unavailable', code: 'family-source-unavailable'};
    }

    return createTenantFamilyResolver({source, providerBaseUrl, observedAt});
}

/**
 * @summary Fetches PR identity, review history, and home-repo activation issue via `GET_PULL_REQUEST_ID`.
 * @param {Object}   options
 * @param {Function} options.query                 GraphQL query function.
 * @param {Number}   options.activationIssueNumber Review-budget activation issue number.
 * @param {Object}   options.target                Resolved repository target.
 * @param {Number}   options.prNumber              Pull request number.
 * @returns {Promise<{idData: Object|null, activationIssue: Object|undefined, pullRequest: Object|undefined}>}
 */
async function fetchPullRequestId({query, activationIssueNumber, target, prNumber}) {
    const idData = await query(GET_PULL_REQUEST_ID, {
        activationIssueNumber,
        homeOwner: aiConfig.owner,
        homeRepo : aiConfig.repo,
        owner    : target.owner,
        repo     : target.repo,
        prNumber
    }).catch(nullIfNotFound);

    // `repository` fallback keeps injected legacy fixtures readable while production
    // queries split home-policy activation from selected-target PR history.
    return {
        idData,
        activationIssue: idData?.homeRepository?.activationIssue ?? idData?.repository?.activationIssue,
        pullRequest    : idData?.targetRepository?.pullRequest   ?? idData?.repository?.pullRequest
    };
}

function stableStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(',')}]`;
    }

    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map(key =>
            `${JSON.stringify(key)}:${stableStringify(value[key])}`
        ).join(',')}}`;
    }

    return JSON.stringify(value);
}

function digestValue(value) {
    return `sha256:${createHash('sha256').update(stableStringify(value)).digest('hex')}`;
}

function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }

    Object.values(value).forEach(deepFreeze);

    return Object.freeze(value);
}

function createCodedError(code, message) {
    return Object.assign(new Error(message), {code});
}

function normalizeRequestedReviewer(node) {
    const reviewer = node?.requestedReviewer;

    if (reviewer?.__typename === 'User' && reviewer.login) {
        return {kind: 'user', login: reviewer.login};
    }

    if (reviewer?.__typename === 'Team' && reviewer.slug && reviewer.organization?.login) {
        return {kind: 'team', login: `${reviewer.organization.login}/${reviewer.slug}`};
    }

    return {kind: 'unknown', login: null};
}

/**
 * @summary Reads the reviewer state GitHub actually seated out of a `requested_reviewers` REST response.
 *
 * The `POST`/`DELETE` `requested_reviewers` endpoints answer with the full pull-request object, whose
 * `requested_reviewers` / `requested_teams` arrays are the post-mutation truth. That makes the response
 * itself the verification channel — no follow-up read is needed, and none should be added: a second call
 * would open a window in which a concurrent change could make the read disagree with what this call did.
 *
 * Logins are lower-cased because GitHub treats them case-insensitively (a caller passing `Neo-GPT` is
 * seated as `neo-gpt`); comparing raw would report a seated reviewer as missing.
 *
 * @param {string} stdout Raw `gh api` stdout for the mutation.
 * @returns {{users: Set<string>, teams: Set<string>}|null} Seated logins/slugs, or `null` when the payload
 * does not carry the expected shape — an unverifiable result the caller must surface as a failure rather
 * than degrade into an echo of its own request.
 */
function parseSeatedReviewerState(stdout) {
    let parsed;

    try {
        parsed = JSON.parse(stdout);
    } catch {
        return null;
    }

    const {requested_reviewers: users, requested_teams: teams} = parsed || {};

    // Both arrays must be present. A payload missing them proves nothing about who is seated, and
    // treating "absent" as "empty" would silently resurrect the false-success this guard exists to stop.
    if (!Array.isArray(users) || !Array.isArray(teams)) {
        return null;
    }

    return {
        users: new Set(users.map(user => user?.login?.toLowerCase()).filter(Boolean)),
        teams: new Set(teams.map(team => team?.slug?.toLowerCase()).filter(Boolean))
    };
}

/**
 * @summary Parses the source-owned mergeability coordinate used before reviewer admission.
 *
 * GitHub's pull-request REST response is deliberately used instead of `mergeStateStatus`: the latter
 * also expresses review/check/base-update policy (`BLOCKED`, `BEHIND`, `UNSTABLE`), while the boolean
 * `mergeable` answers the narrower question this gate owns — whether the head can be combined with the
 * current base. `null` is an asynchronous-computation receipt, not a negative or positive verdict.
 *
 * @param {Object|String} response GitHub pull-request response from a bound REST client or the CLI.
 * @returns {{mergeable: Boolean|null, mergeableState: String|null, headSha: String, baseSha: String}|null}
 * A coordinate-bearing observation, or `null` when the response cannot support an admission verdict.
 */
function parseReviewAdmissionMergeability(response) {
    let parsed;

    try {
        parsed = typeof response === 'string' ? JSON.parse(response) : response;
    } catch {
        return null;
    }

    const mergeable = parsed?.mergeable,
          headSha   = parsed?.head?.sha,
          baseSha   = parsed?.base?.sha;

    if (![true, false, null].includes(mergeable) || typeof headSha !== 'string' || typeof baseSha !== 'string') {
        return null;
    }

    return {
        mergeable,
        mergeableState: typeof parsed.mergeable_state === 'string' ? parsed.mergeable_state : null,
        headSha,
        baseSha,
        branchContext : parsePullRequestBranchContext(parsed)
    };
}

/**
 * @summary Reads live PR mergeability with a bounded retry for GitHub's documented `null` state.
 *
 * The retry is source-classified and bounded: only a structurally valid response whose `mergeable`
 * field is exactly `null` waits. Invalid JSON/coordinates fail immediately, and `true`/`false` are
 * terminal. This keeps reviewer assignment unavailable rather than falsely clean while GitHub's test
 * merge is still computing.
 *
 * @param {Object} options
 * @param {Function} options.readObservation Reads the next source-owned mergeability coordinate.
 * @param {Function} options.waitFn Retry-delay seam.
 * @param {Number} options.attempts Maximum source reads.
 * @returns {Promise<{kind: 'mergeable'|'conflicting'|'unavailable', reason: String|null, attempts: Number, observation: Object|null}>}
 */
async function readReviewAdmissionMergeability({readObservation, waitFn, attempts}) {
    let observation = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        observation = await readObservation();

        if (!observation) {
            return {kind: 'unavailable', reason: 'invalid-response', attempts: attempt, observation: null};
        }

        if (observation.mergeable === true) {
            return {kind: 'mergeable', reason: null, attempts: attempt, observation};
        }

        if (observation.mergeable === false) {
            return {kind: 'conflicting', reason: null, attempts: attempt, observation};
        }

        if (attempt < attempts) {
            await waitFn(REVIEW_ADMISSION_MERGEABILITY_DELAY_MS * (2 ** (attempt - 1)));
        }
    }

    return {kind: 'unavailable', reason: 'mergeability-pending', attempts, observation};
}

/**
 * @summary Runs the live REST mergeability admission gate for PR approvals and reviewer requests.
 *
 * Preserves the surface-specific error asymmetry: `'approval'` catches live source-read throws into
 * `PR_MERGEABILITY_UNAVAILABLE` (with `omitMissingShas: true`) and enforces reviewed-head parity, while
 * `'reviewers'` lets transport throws bubble to `GH_API_ERROR`.
 *
 * @param {Object}   options
 * @param {'approval'|'reviewers'} options.mode
 * @param {Number}   options.pr_number
 * @param {Object}   options.target
 * @param {Function} options.readRaw
 * @param {Function} options.waitFn
 * @param {Number}   options.attempts
 * @param {String}   [options.expectedHeadOid]
 * @param {String}   [options.conflictCode='PR_MERGE_CONFLICT']
 * @param {String}   [options.unavailableCode='PR_MERGEABILITY_UNAVAILABLE']
 * @returns {Promise<{failure: Object|null, headSha: String|null}>}
 */
async function admitMergeablePullRequest({
    mode,
    pr_number,
    target,
    readRaw,
    waitFn,
    attempts,
    expectedHeadOid,
    conflictCode    = 'PR_MERGE_CONFLICT',
    unavailableCode = 'PR_MERGEABILITY_UNAVAILABLE'
}) {
    const isApproval = mode === 'approval',
          refuse     = (code, message, coordinate, usedAttempts, omitMissingShas = false) => {
              const error   = code === 'PR_MERGE_CONFLICT' ? 'Pull request has merge conflicts' : 'Pull request mergeability unavailable',
                    headSha = coordinate?.headSha,
                    baseSha = coordinate?.baseSha;

              return {
                  headSha: null,
                  failure: failEnvelope(code, error, message, {
                      pr_number,
                      ...(!omitMissingShas || headSha ? {headSha} : {}),
                      ...(!omitMissingShas || baseSha ? {baseSha} : {}),
                      mergeabilityAttempts: usedAttempts
                  })
              };
          };
    let observedReads   = 0,
        lastObservation = null,
        admission;

    const runPoll = () => readReviewAdmissionMergeability({
        readObservation: async () => {
            observedReads++;
            const parsed = parseReviewAdmissionMergeability(await readRaw());
            if (parsed) lastObservation = parsed;
            return parsed;
        },
        waitFn,
        attempts
    });

    if (isApproval) {
        try {
            admission = await runPoll();
        } catch (mergeabilityError) {
            logger.warn(`Approval mergeability read failed on ${target.fullName} PR #${pr_number}: ${mergeabilityError.message}`);
            const usedAttempts = Math.max(1, observedReads);
            return refuse(
                unavailableCode,
                `Cannot submit APPROVED review on PR #${pr_number}: live GitHub pull-request read failed after ${usedAttempts} source read(s) (${mergeabilityError.message}; separate pre-submit source read, reviewer requests unchanged). Retry after GitHub REST mergeability is reachable.`,
                lastObservation,
                usedAttempts,
                true
            );
        }
    } else {
        admission = await runPoll();
    }

    const coordinate = (isApproval ? admission.observation || lastObservation : admission.observation) || {};

    if (expectedHeadOid && coordinate.headSha && coordinate.headSha !== expectedHeadOid) {
        logger.warn(`Approval mergeability head mismatch on ${target.fullName} PR #${pr_number}: reviewed ${expectedHeadOid}, observed ${coordinate.headSha}`);
        return refuse(
            unavailableCode,
            `Cannot submit APPROVED review on PR #${pr_number}: live GitHub pull-request read observed head ${coordinate.headSha} on base ${coordinate.baseSha}, which differs from reviewed head ${expectedHeadOid} (separate pre-submit source read; reviewer requests unchanged). Re-read the pull request before approving.`,
            coordinate,
            admission.attempts
        );
    }

    if (admission.kind === 'conflicting') {
        logger.warn(`Refusing ${isApproval ? 'APPROVED review' : 'reviewer assignment'} on conflicting ${target.fullName} PR #${pr_number}`);
        return refuse(
            conflictCode,
            isApproval
                ? `Cannot submit APPROVED review on PR #${pr_number}: live GitHub pull-request read observed head ${coordinate.headSha} conflicting with current base ${coordinate.baseSha} (separate pre-submit source read; reviewer requests and public check history are unchanged). Rebase or resolve conflicts, then re-run current-head CI before approving.`
                : `Cannot request reviewers on PR #${pr_number}: GitHub reports the live head cannot be merged with the current base. Rebase or resolve conflicts, then re-run current-head CI and reviewer admission.`,
            coordinate,
            admission.attempts
        );
    }

    if (admission.kind !== 'mergeable') {
        logger.warn(`${isApproval ? 'Approval' : 'Reviewer admission'} mergeability unavailable on ${target.fullName} PR #${pr_number}: ${admission.reason}`);
        return refuse(
            unavailableCode,
            isApproval
                ? `Cannot submit APPROVED review on PR #${pr_number}: live GitHub pull-request read did not produce a usable mergeability verdict after ${admission.attempts} source read(s) (${admission.reason}; separate pre-submit source read, reviewer requests unchanged, and unavailable is not evidence of either a conflict or a clean head). Retry after GitHub finishes computing the test merge.`
                : `Cannot request reviewers on PR #${pr_number}: GitHub did not produce a usable mergeability verdict after ${admission.attempts} source read(s) (${admission.reason}). Retry after GitHub finishes computing the test merge; unavailable is not evidence of either a conflict or a clean head.`,
            coordinate,
            admission.attempts,
            isApproval
        );
    }

    return {failure: null, headSha: coordinate.headSha, branchContext: coordinate.branchContext ?? null};
}

/**
 * @summary Builds the normalized success payload for `managePrReview` create/update mutations.
 * @param {String} message Human-readable confirmation message.
 * @param {Object} review  Returned `pullRequestReview` GraphQL node.
 * @param {Object} [extra] Optional action-specific metadata.
 * @returns {Object}
 */
function buildReviewMutationResult(message, review, extra) {
    return {
        message,
        reviewId   : review.id,
        state      : review.state,
        url        : review.url,
        submittedAt: review.submittedAt,
        ...extra
    };
}

/**
 * @summary Wraps a structured review validation failure with `valid: false` for dry-run validation replies.
 * @param {Object} failure Structured service error envelope.
 * @returns {Object}
 */
function invalidReview(failure) {
    return {valid: false, ...failure};
}

/**
 * @summary Wait seam for bounded mergeability polling; tests inject a zero-cost implementation.
 * @param {Number} delay Delay in milliseconds.
 * @returns {Promise<void>}
 */
function waitForReviewAdmissionMergeability(delay) {
    return new Promise(resolve => setTimeout(resolve, delay));
}

/**
 * @summary Projects one PR board row with explicit nulls when GitHub does not prove a freshness field.
 * @param {Object} pullRequest GitHub pull-request node from the list query.
 * @returns {Object}
 */
function normalizePullRequestListItem(pullRequest) {
    const
        reviewConnection = pullRequest.reviewRequests,
        reviewers        = Array.isArray(reviewConnection?.nodes)
            ? reviewConnection.nodes.map(normalizeRequestedReviewer).sort(compareStable)
            : null,
        reviewSourceReady = Array.isArray(reviewers) &&
            typeof reviewConnection?.pageInfo?.hasNextPage === 'boolean' &&
            !reviewConnection.pageInfo.hasNextPage &&
            reviewers.every(item => item.kind !== 'unknown');

    return {
        number          : pullRequest.number,
        title           : pullRequest.title,
        url             : pullRequest.url,
        createdAt       : pullRequest.createdAt,
        author          : pullRequest.author,
        state           : pullRequest.state,
        mergedAt        : pullRequest.mergedAt ?? null,
        reviewDecision  : pullRequest.reviewDecision ?? null,
        reviewRequests  : reviewSourceReady ? reviewers : null,
        baseRefName     : pullRequest.baseRefName ?? null,
        headRefOid      : pullRequest.headRefOid ?? null,
        mergeStateStatus: pullRequest.mergeStateStatus ?? null
    }
}

/**
 * @summary Validates the optional caller-owned believed-open PR coordinate before GitHub I/O.
 * @param {Number[]|undefined} believedOpen Candidate exact pull-request numbers.
 * @returns {String|null} A validation message, or null when the coordinate is valid or absent.
 */
function getBelievedOpenValidationMessage(believedOpen) {
    if (believedOpen === undefined) return null;
    if (!Array.isArray(believedOpen)) return 'believedOpen must be an array when provided.';
    if (believedOpen.length > MAX_BELIEVED_OPEN) return `believedOpen accepts at most ${MAX_BELIEVED_OPEN} pull-request numbers.`;
    if (!believedOpen.every(number => Number.isInteger(number) && number > 0)) return 'believedOpen entries must be positive integers.';
    if (new Set(believedOpen).size !== believedOpen.length) return 'believedOpen entries must be unique.';

    return null;
}

/**
 * @summary Classifies every submitted PR coordinate from its direct aliased GitHub row.
 *
 * Only typed errors whose exact path is `['repository', alias]` belong to an alias; other paths
 * describe different observations and are ignored.
 *
 * @param {Object} repository Repository result containing the direct alias fields.
 * @param {Array<{alias: String, number: Number}>} lookups Ordered alias-to-number lookup plan.
 * @param {Object[]} [errors=[]] Typed partial-response errors returned beside repository data.
 * @returns {{stillOpen: Number[], falsified: Object[], unverifiable: Object[]}}
 */
function projectBelievedOpen(repository, lookups, errors = []) {
    const stillOpen    = [],
          falsified    = [],
          unverifiable = [],
          errorList    = Array.isArray(errors) ? errors : [];

    for (const {alias, number} of lookups) {
        const pullRequest  = repository[alias],
              aliasPresent = Object.hasOwn(repository, alias),
              aliasErrors  = errorList.filter(err =>
                  Array.isArray(err?.path) && err.path.length === 2 && err.path[0] === 'repository' && err.path[1] === alias
              );

        if (aliasErrors.length > 0) {
            const notFoundRow = aliasPresent && pullRequest === null && aliasErrors.length === 1 && aliasErrors[0]?.type === 'NOT_FOUND';
            unverifiable.push({number, reason: notFoundRow ? 'not-found' : 'lookup-error'});
        } else if (!aliasPresent || !isPlainObject(pullRequest) || pullRequest.number !== number) {
            unverifiable.push({number, reason: 'unresolved'});
        } else if (pullRequest.state === 'OPEN') {
            stillOpen.push(number);
        } else if (pullRequest.state === 'CLOSED' || pullRequest.state === 'MERGED') {
            falsified.push({number, state: pullRequest.state, mergedAt: pullRequest.mergedAt ?? null});
        } else {
            unverifiable.push({number, reason: 'unrecognized-state'});
        }
    }

    return {stillOpen, falsified, unverifiable};
}

function normalizeMergeReadinessSnapshot(pullRequest, viewer) {
    if (!pullRequest) {
        throw createCodedError('PR_NOT_FOUND', 'The pull request does not exist or is not visible.');
    }
    if (typeof pullRequest.body !== 'string') {
        throw createCodedError('PR_SOURCE_UNREADABLE', 'The pull-request body was not acquired; author identity and disclosure are unavailable.');
    }

    const reviewConnection = pullRequest.reviewRequests;
    const reviewers        = (reviewConnection?.nodes || []).map(normalizeRequestedReviewer).sort(compareStable);
    // Only APPROVED reviews are carried, and the narrowing is deliberate rather than incidental.
    // This collection exists to answer "which commit earned the approval", and it also enters the
    // double-read drift comparison — so keeping COMMENTED/PENDING reviews would fail observations
    // with SOURCE_CHANGED_DURING_READ every time a peer left a comment mid-read, for a change that
    // moves no readiness. A CHANGES_REQUESTED landing mid-read still trips the comparison, through
    // `reviewDecision`, which is where that state actually lives.
    const reviewsConnection  = pullRequest.reviews;
    const commentsConnection = pullRequest.comments;
    const approvals          = (reviewsConnection?.nodes || [])
        .filter(node => node?.state === 'APPROVED' && node?.commit?.oid && node?.submittedAt)
        // `login` rides along because the cross-family mandate is a question about WHO approved,
        // and this map is the only place the reviewer identity survives into the snapshot. It is
        // drift-safe: a login is a fixed property of a node whose arrival already moves this array.
        .map(node => ({oid: node.commit.oid, submittedAt: node.submittedAt, author: normalizeFamilyActor(node.author)}))
        // Sorted rather than trusting connection order: the caller reads `.at(-1)` as "latest", and
        // an ordering assumption that holds today would fail silently — as a WRONG anchor, not a
        // missing one. `oid` breaks ties so two approvals sharing a timestamp stay deterministic
        // across the two reads, which the drift comparison requires.
        .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.oid.localeCompare(b.oid));
    const commit            = pullRequest.commits?.nodes?.[0]?.commit || null;
    const rollup            = commit?.statusCheckRollup;
    const contextConnection = rollup?.contexts;
    const rawContexts       = Array.isArray(contextConnection?.nodes) ? contextConnection.nodes : [];
    const selection         = selectLatestWorkflowContexts(rawContexts.map(classifyEmittedContext));
    const emittedContexts   = selection.contexts.sort(compareStable);

    return {
        number          : pullRequest.number,
        createdAt       : pullRequest.createdAt ?? null,
        viewer          : normalizeFamilyActor(viewer),
        author          : normalizeFamilyActor(pullRequest.author),
        state           : pullRequest.state,
        mergedAt        : pullRequest.mergedAt,
        baseRefName     : pullRequest.baseRefName,
        baseRefOid      : pullRequest.baseRefOid ?? null,
        headRefOid      : pullRequest.headRefOid,
        mergeStateStatus: pullRequest.mergeStateStatus,
        reviewDecision  : pullRequest.reviewDecision,
        authorLogin     : pullRequest.author?.login ?? null,
        // Only a protected founding identityKey can bind this literal self-id. A social name alone
        // falls back to the immutable opener. Carry the derived key so unrelated prose edits do not drift the read.
        authorSelfIdLogin: parseBoundSelfIdKey(pullRequest.body ?? '') ?? null,
        closeTargets     : [...new Set(collectPrCloseTargets(pullRequest.body ?? ''))].sort((a, b) => a - b),
        // An outside author's family is the one the pull request names, so the snapshot keeps
        // GitHub's association and the DERIVED families, never the body or the commit messages.
        // Commits past the read may name more families, so a read that did not reach the end says so.
        authorAssociation        : pullRequest.authorAssociation ?? null,
        ...extractOutsideSnapshotEvidence(pullRequest, commentsConnection?.nodes || [], {includeMessages: false}),
        // DERIVED facts, never raw text. Same reasoning as `authorSelfIdLogin`: this snapshot is
        // compared by `stableStringify` across two reads.
        holdComments : readMergeHoldComments(commentsConnection),
        approverFacts: readApproverFacts(pullRequest),
        // EVERY submitted review, not just approvals: a hold is cleared by a newer submitted review
        // from the same reviewer in ANY state, so filtering to APPROVED here would leave a
        // CHANGES_REQUESTED-then-re-review sequence reading as still held.
        //
        // `state` rides along because the hold reader needs BOTH halves of the timeline: any
        // submission clears a hold, but only an APPROVED one grants the standing to raise one.
        // Dropping it here is what let a commenter with no review read as an active holder.
        reviewSubmissions: (reviewsConnection?.nodes || [])
            .filter(node => node?.author?.login && node?.submittedAt)
            .map(node => ({login: node.author.login, state: node.state ?? null, submittedAt: node.submittedAt}))
            .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.login.localeCompare(b.login)),
        reviewRequests  : {
            available  : Boolean(reviewConnection && Array.isArray(reviewConnection.nodes)),
            hasNextPage: Boolean(reviewConnection?.pageInfo?.hasNextPage),
            nodes      : reviewers
        },
        approvals       : {
            available      : Boolean(reviewsConnection && Array.isArray(reviewsConnection.nodes) &&
                reviewsConnection.nodes.every(node => node && KNOWN_REVIEW_STATES.includes(node.state))),
            hasPreviousPage: Boolean(reviewsConnection?.pageInfo?.hasPreviousPage),
            nodes          : approvals
        },
        checks: {
            commitAvailable  : Boolean(commit),
            commitOid        : commit?.oid ?? null,
            rollupAvailable  : Boolean(contextConnection && Array.isArray(contextConnection.nodes)),
            hasNextPage      : Boolean(contextConnection?.pageInfo?.hasNextPage),
            totalCount       : contextConnection?.totalCount ?? null,
            rawCount         : rawContexts.length,
            selectionReadable: selection.readable,
            nodes            : emittedContexts
        }
    };
}

/**
 * @summary Reads the complete effective branch-rule population before reducing required contexts.
 *
 * GitHub paginates the branch-rules endpoint. A single readable JSON array is therefore not proof
 * that an empty required-context set is authoritative: a required-status-check rule may live on a
 * later page. Every page uses GitHub's maximum supported page size and only a terminal short page
 * proves completeness. The hard page ceiling fails closed instead of turning an unexpectedly large
 * or non-advancing source into a vacuous green result.
 *
 * @param {Function} rest      GitHub REST reader.
 * @param {String}   rulesPath Branch-rules endpoint without pagination parameters.
 * @returns {Promise<Object[]>} Complete branch-rule population.
 * @throws {Error} When a page is malformed or the bounded read cannot prove completeness.
 */
async function readCompleteBranchRules(rest, rulesPath) {
    const rules = [];

    for (let page = 1; page <= MERGE_READINESS_RULES_MAX_PAGES; page++) {
        const pageRules = await rest('GET', `${rulesPath}?per_page=${MERGE_READINESS_RULES_PAGE_SIZE}&page=${page}`);

        if (!Array.isArray(pageRules)) {
            throw createCodedError('REQUIRED_SET_UNREADABLE', 'Branch-rules response is not an array.');
        }

        rules.push(...pageRules);

        if (pageRules.length < MERGE_READINESS_RULES_PAGE_SIZE) {
            return rules;
        }
    }

    throw createCodedError(
        'REQUIRED_SET_UNREADABLE',
        `Branch-rules response exceeded the bounded ${MERGE_READINESS_RULES_MAX_PAGES}-page read.`
    );
}

/**
 * @summary Reads open sibling pull requests closing any of the same close-target issues, sorted by creation time.
 *
 * Returns an empty list when no close target is declared or no other open pull request closes it, and returns
 * `'unknown'` (never an empty list) if any close-target lookup fails, returns malformed data, or truncates.
 * @param {Object}   options
 * @param {String}   options.owner        Repository owner.
 * @param {String}   options.repo         Repository name.
 * @param {Number}   options.prNumber     Current pull request number (excluded from the result).
 * @param {Number[]} options.closeTargets Deduplicated close-target issue numbers.
 * @param {Function} options.query        GraphQL query runner.
 * @returns {Promise<{value: Array<{number: Number, author: String|null, createdAt: String, isDraft: Boolean}>|'unknown', audit: Object[]}>}
 */
async function readCompetingPullRequests({owner, repo, prNumber, closeTargets, query}) {
    if (!closeTargets.length) return {value: [], audit: []};

    const byNumber  = new Map(),
          audit     = [],
          pushAudit = (issue, outcome, extra) => {
              if (outcome === 'failed') failed = true;
              audit.push({source: 'github-graphql:competing-pull-requests', issue, outcome, ...extra});
          };
    let failed = false;

    for (const issueNumber of closeTargets) {
        try {
            const data       = await query(GET_ISSUE_COMPETING_PULL_REQUESTS, {owner, repo, issueNumber}),
                  connection = data?.repository?.issue?.closedByPullRequestsReferences;

            if (!connection || !Array.isArray(connection.nodes) || connection.pageInfo?.hasNextPage !== false) {
                pushAudit(issueNumber, 'failed', {reason: connection?.pageInfo?.hasNextPage === true ? 'truncated' : 'unreadable'});
                continue;
            }

            let malformed = false;

            for (const node of connection.nodes) {
                if (!node || typeof node !== 'object') { malformed = true; break; }
                if (node.number === prNumber || (node.state && node.state !== 'OPEN')) continue;
                if (!Number.isInteger(node.number) || node.number < 1 || typeof node.createdAt !== 'string' || !node.createdAt) {
                    malformed = true;
                    break;
                }
                if (!byNumber.has(node.number)) {
                    byNumber.set(node.number, {
                        number   : node.number,
                        author   : node.author?.login ?? null,
                        createdAt: node.createdAt,
                        isDraft  : Boolean(node.isDraft)
                    });
                }
            }

            pushAudit(issueNumber, malformed ? 'failed' : 'read', malformed ? {reason: 'malformed'} : undefined);
        } catch (error) {
            pushAudit(issueNumber, 'failed', {message: error.message});
        }
    }

    if (failed) return {value: 'unknown', audit};

    return {
        value: [...byNumber.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.number - b.number),
        audit
    };
}

/**
 * @summary Captures a whole authenticated operation or refuses an incomplete internal test binding.
 * @param {Object} dependencies Optional complete query/rest/source bundle; omitted means production.
 * @returns {Promise<Object>} One immutable credential/endpoint acquisition.
 */
async function acquireReviewOperation({query, rest, source} = {}) {
    if (query === undefined && rest === undefined && source === undefined) {
        return GraphqlService.createOperationClient();
    }
    if (typeof query !== 'function' || typeof rest !== 'function' || source?.authProvider !== 'github' ||
        typeof source.providerBaseUrl !== 'string' || !source.providerBaseUrl) {
        throw createCodedError('GITHUB_SOURCE_UNBOUND', 'A complete authenticated query/rest/source acquisition is required.');
    }
    return {query, rest, source};
}

/**
 * @summary Reports whether a normalized forge actor is an immutable authenticated User with databaseId and login.
 * @param {Object|null|undefined} viewer Normalized forge viewer.
 * @returns {Boolean}
 */
function isBoundUserViewer(viewer) {
    return viewer?.__typename === 'User' && Boolean(viewer.databaseId) && Boolean(viewer.login);
}

async function buildMergeReadinessProjection({
    prNumber,
    identityAssertion,
    owner = aiConfig.owner,
    repo = aiConfig.repo,
    query,
    rest,
    source,
    readFamilySource,
    requireIdentity = true,
    now = () => new Date()
}) {
    const observedValue = now(),
          observedAt    = (observedValue instanceof Date ? observedValue : new Date(observedValue)).toISOString(),
          rawPrincipals = identityAssertion?.principals || {},
          principals    = {
              agentIdentity     : rawPrincipals.agentIdentity || null,
              githubLogin       : rawPrincipals.githubLogin || null,
              memoryCoreIdentity: rawPrincipals.memoryCoreIdentity || null
          },
          audit         = [],
          fail          = ({code, message, audit: failAudit = audit, source: failSource = {}}) => deepFreeze({
              schemaVersion: MERGE_READINESS_SCHEMA_VERSION,
              projection   : MERGE_READINESS_PROJECTION,
              repo         : `${owner}/${repo}`,
              pr           : prNumber,
              observedAt,
              principals,
              verdict      : 'unavailable',
              source       : failSource,
              blockers     : [{code, message}],
              audit        : failAudit
          });

    if (requireIdentity && (!identityAssertion?.ok || !principals.agentIdentity || !principals.githubLogin)) {
        return fail({
            code   : 'IDENTITY_BINDING_MISSING',
            message: 'The merge-readiness projection requires bound AgentIdentity and GitHub principals.',
            audit  : [{source: 'identity-assertion', outcome: 'failed'}]
        });
    }

    const identityBindingComplete = requireIdentity && Boolean(principals.memoryCoreIdentity);

    try {
        ({query, rest, source} = await acquireReviewOperation({query, rest, source}));
    } catch (error) {
        return fail({code: error.code || 'GITHUB_SOURCE_UNBOUND', message: error.message});
    }

    const variables      = {owner, repo, prNumber};
    const snapshotSource = s => ({base: s.baseRefName, head: s.headRefOid});
    const readStep       = async (sourceName, call, reader, {code, useErrorCode = false, fallbackSource}) => {
        try {
            const value = await reader();
            if (value?.__fail) return {failure: value.__fail};
            audit.push({source: sourceName, call, outcome: 'read'});
            return {value};
        } catch (error) {
            return {
                failure: fail({
                    code   : useErrorCode ? (error.code || code) : code,
                    message: error.message,
                    audit  : [...audit, {source: sourceName, call, outcome: 'failed'}],
                    ...(fallbackSource ? {source: fallbackSource} : {})
                })
            };
        }
    };
    const readSnapshot = async () => {
        const data = await query(GET_MERGE_READINESS, variables);
        return normalizeMergeReadinessSnapshot(data?.repository?.pullRequest, data?.viewer);
    };
    const snapshots = [];
    const ruleSets  = [];
    let   rulesPath;

    for (const call of [1, 2]) {
        const snapRead = await readStep('github-graphql:pull-request-readiness', call, async () => {
            const snap = await readSnapshot();

            if (call === 1) {
                if (!requireIdentity) principals.githubLogin = snap.viewer.login;
                if (!isBoundUserViewer(snap.viewer) || snap.viewer.login !== principals.githubLogin) {
                    return {__fail: fail({code: 'GITHUB_VIEWER_MISMATCH', message: 'The captured forge viewer does not match the bound tool identity.'})};
                }
            }

            return snap;
        }, {code: 'PR_SOURCE_UNREADABLE', useErrorCode: true, fallbackSource: snapshots[0] && snapshotSource(snapshots[0])});

        if (snapRead.failure) return snapRead.failure;
        snapshots.push(snapRead.value);
        rulesPath ??= `/repos/${owner}/${repo}/rules/branches/${encodeURIComponent(snapshots[0].baseRefName)}`;

        const rulesRead = await readStep(
            `github-rest:${rulesPath}`,
            call,
            async () => parseRequiredContexts(await readCompleteBranchRules(rest, rulesPath), compareStable),
            {code: 'REQUIRED_SET_UNREADABLE', fallbackSource: snapshotSource(snapRead.value)}
        );

        if (rulesRead.failure) return rulesRead.failure;
        ruleSets.push(rulesRead.value);
    }

    const [firstSnapshot, snapshot]      = snapshots;
    const [firstRules, requiredContexts] = ruleSets;

    if (stableStringify(firstSnapshot) !== stableStringify(snapshot) || stableStringify(firstRules) !== stableStringify(requiredContexts)) {
        const summarize = s => ({...snapshotSource(s), state: s.state});

        return fail({
            code   : 'SOURCE_CHANGED_DURING_READ',
            message: 'Pull-request readiness state or its effective required-context set changed during the observation.',
            source : {initial: summarize(firstSnapshot), final: summarize(snapshot)}
        });
    }
    const competing         = await readCompetingPullRequests({owner, repo, prNumber, closeTargets: snapshot.closeTargets, query});
    const comparison        = compareRequiredAndEmittedContexts(requiredContexts, snapshot.checks.nodes);
    const reviewSourceReady = snapshot.reviewRequests.available &&
        !snapshot.reviewRequests.hasNextPage &&
        snapshot.reviewRequests.nodes.every(item => item.kind !== 'unknown');
    // A commit that starts no check, in a repository that requires none, is no unread rollup.
    const withoutChecks    = snapshot.approverFacts.withoutChecks && requiredContexts.length === 0;
    const checkSourceReady = withoutChecks || snapshot.checks.commitAvailable &&
        snapshot.checks.rollupAvailable &&
        !snapshot.checks.hasNextPage &&
        Number.isInteger(snapshot.checks.totalCount) &&
        snapshot.checks.totalCount === snapshot.checks.rawCount &&
        snapshot.checks.selectionReadable &&
        snapshot.checks.nodes.every(item => item.kind !== 'unknown') &&
        snapshot.checks.commitOid === snapshot.headRefOid;
    const checksGreen         = checkSourceReady && comparison.requiredStates.every(item => item.state === 'success');
    const selectedChecksGreen = checkSourceReady && snapshot.checks.nodes.every(item => item.state === 'success');
    const checksVerdict       = withoutChecks ? 'none' : checkSourceReady ? (selectedChecksGreen ? 'green' : 'not-green') : 'unknown';
    const nonRequiredFailures = checkSourceReady
        ? comparison.emittedOnly.filter(item => item.state === 'failing').map(context => {
            const name  = context?.name || 'unnamed-check',
                  owner = context?.workflow?.name || context?.integration;
            return owner && owner !== name ? `${name} [${owner}]` : name;
        })
        : undefined;
    const reviewRequests = reviewSourceReady ? snapshot.reviewRequests.nodes.map(item => item.login) : undefined;
    const sourceBlockers = [
        ...(!reviewSourceReady ? [{code: 'REVIEW_REQUESTS_UNREADABLE', message: 'The requested-reviewer connection is missing, truncated, or contains an unknown reviewer type.'}] : []),
        ...(!checkSourceReady ? [{code: 'EMITTED_CONTEXTS_UNREADABLE', message: 'The head check-rollup is missing, truncated, malformed, or bound to a different commit.'}] : []),
        ...comparison.requiredStates
            .filter(item => item.state !== 'success')
            .map(item => ({code: item.state.toUpperCase().replaceAll('-', '_'), message: `Required context '${item.context}' is ${item.state}.`}))
    ];

    // The approval anchor is a REPORTING channel, not part of the predicate, so an unreadable
    // connection yields `undefined` — which the validator reads as "not reported", never as
    // "fresh". That inverts the fail-closed rule every other field here follows, and it has to:
    // the other fields certify readiness, so an un-queried one must block; this one certifies
    // nothing, and a caller that never asks for it is not making a weaker claim.
    const approvedAtOid = snapshot.approvals.available ? snapshot.approvals.nodes.at(-1)?.oid : undefined;
    // One operator-owned tenant-roster observation supplies every actor and historical interval in this decision.
    const familyResolver = await createOperationFamilyResolver({
        readFamilySource, viewer: snapshot.viewer, providerBaseUrl: source.providerBaseUrl, observedAt
    });
    const crossFamilyVerdict = await resolveMergeReadinessCrossFamilyVerdict({familyResolver, snapshot, owner, repo, rest});
    const familyUnavailable  = crossFamilyVerdict?.sourceState !== 'available' || crossFamilyVerdict?.qualified === false;
    if (familyUnavailable) {
        sourceBlockers.push({code: crossFamilyVerdict?.code || 'family-evidence-unavailable',
            message: 'Family evidence could not be qualified; reconcile the named source or historical classification before certifying readiness.'});
    }

    // The reviewer-hold gate. Unavailable comments yield `undefined` rather than an empty verdict:
    // "the comments were not fetched" and "nobody is holding" are different facts, and only the
    // first should read as unresolved.
    const holdVerdict = snapshot.holdComments.available
        ? resolveMergeHold({comments: snapshot.holdComments.nodes, reviews: snapshot.reviewSubmissions, truncated: snapshot.holdComments.truncated})
        : undefined;

    const predicate = validateMergeReady({
        state           : snapshot.state,
        mergedAt        : snapshot.mergedAt,
        reviewDecision  : snapshot.reviewDecision,
        checksGreen,
        mergeStateStatus: snapshot.mergeStateStatus,
        reviewRequests,
        crossFamilyVerdict,
        holdVerdict,
        approvedAtOid,
        headRefOid      : snapshot.headRefOid,
        nonRequiredFailures
    });
    const sourceMergeReady    = predicate.strictMergeReady && sourceBlockers.length === 0;
    const certifiedMergeReady = sourceMergeReady && identityBindingComplete;
    const certification       = {
        affects: ['b-prime-certification'],
        ...(!requireIdentity
            ? {outcome: 'read-only-observation', code: null, missingPrincipals: []}
            : identityBindingComplete
                ? {outcome: sourceMergeReady ? 'issued' : 'withheld-artifact-not-ready', code: null, missingPrincipals: []}
                : {outcome: 'unbound-certification-withheld', code: 'IDENTITY_BINDING_MISSING', missingPrincipals: ['memoryCoreIdentity']})
    };
    const observationCore = {
        schemaVersion  : MERGE_READINESS_SCHEMA_VERSION,
        repo           : `${owner}/${repo}`,
        pr             : prNumber,
        base           : snapshot.baseRefName,
        head           : snapshot.headRefOid,
        state          : snapshot.state,
        mergedAt       : snapshot.mergedAt,
        observedAt,
        principals,
        acquisition    : {...source, viewer: snapshot.viewer},
        identityBinding: {
            complete: identityBindingComplete,
            missing : identityBindingComplete ? [] : requireIdentity ? ['memoryCoreIdentity'] : ['agentIdentity', 'memoryCoreIdentity']
        },
        requiredSet: {
            source  : `GET ${rulesPath}`,
            digest  : digestValue(requiredContexts),
            contexts: requiredContexts
        },
        familyVerdict  : crossFamilyVerdict,
        contextStates  : comparison.requiredStates,
        approvalAnchors: {
            verdictCommitOid       : approvedAtOid ?? null,
            checksEvidenceCommitOid: null,
            checksEvidenceStatus   : 'not-observable-from-review-source'
        },
        predicate
    };
    const observationId = digestValue(observationCore);

    return deepFreeze({
        ...observationCore,
        projection           : MERGE_READINESS_PROJECTION,
        observationId,
        mergeStateStatus     : snapshot.mergeStateStatus,
        reviewDecision       : snapshot.reviewDecision,
        approvedAt           : snapshot.approvals.nodes.at(-1)?.submittedAt ?? null,
        reviewRequests       : reviewRequests ?? null,
        competingPullRequests: competing.value,
        emittedContexts      : snapshot.checks.nodes,
        emittedOnly          : comparison.emittedOnly,
        checksGreen,
        checksVerdict,
        verdict              : familyUnavailable ? 'unavailable' : sourceMergeReady ? 'merge-ready-observed' : 'not-merge-ready',
        certification,
        statement            : sourceMergeReady
            ? `Observed strict merge-ready at ${observedAt} for ${owner}/${repo}#${prNumber} head ${snapshot.headRefOid}.${predicate.advisories.length > 0 ? ` ${predicate.advisories.length} ${predicate.advisories.length === 1 ? 'advisory requires' : 'advisories require'} a reader judgement before merge — see 'advisories'.` : ''}${!requireIdentity ? ' Read-only host observation; no maintainer certificate was requested.' : !identityBindingComplete ? ' B-prime certification is unavailable because Memory Core identity is unbound; this does not change merge eligibility.' : ''}`
            : `Did not observe strict merge-readiness at ${observedAt} for ${owner}/${repo}#${prNumber} head ${snapshot.headRefOid}.`,
        blockers             : [
            ...sourceBlockers,
            ...predicate.blockers.map(message => ({
                code: message.startsWith('non-required check ')
                    ? 'NON_REQUIRED_CHECK_FAILING'
                    : 'STRICT_MERGE_READINESS',
                message
            }))
        ],
        approverMerge        : await resolveApproverMerge({
            repo: observationCore.repo, snapshot, familyVerdict: crossFamilyVerdict, ready: sourceMergeReady, rest, readSnapshot
        }),
        advisories: predicate.advisories.map(message => ({code: 'APPROVAL_ANCHOR_STALE', message})),
        audit     : [
            ...audit,
            ...competing.audit,
            {source: 'validateMergeReady', call: 1, outcome: sourceMergeReady ? 'positive' : 'negative'},
            {
                source : 'memory-core-identity',
                outcome: !requireIdentity ? 'read-only-observation' : identityBindingComplete ? 'bound' : 'unbound-certification-withheld'
            }
        ],
        ...(certifiedMergeReady ? {marker: `[merge-eligible][B-prime:${observationId}]`} : {})
    });
}

/**
 * @summary Whether a Round-2 body declares `N/A — Cycle 1 was Micro-Review` outside fenced blocks.
 * @param {String} body
 * @returns {Boolean}
 */
function hasRound2MicroReviewMetricsExemption(body) {
    return unfencedLines(String(body || '')).some(line => ROUND_2_MICRO_EXEMPTION.test(line))
}

/**
 * @summary Every review reference a Round 2's `**Round-1 Review ID:**` carries, in each form the shape gate accepts:
 * a node id (`PRR_…`), a database id, or a review URL (`#pullrequestreview-<databaseId>`), bare or as a link. A
 * link contributes its label and its URL separately, so the two can be held to naming the same review.
 * @param {String} body
 * @returns {{references: Object[], text: String}} `{kind: 'id'|'databaseId', value}` each; `text` is the cited value,
 * before any ` · ` field
 */
function citedRound1Review(body) {
    const text = (/\*\*Round-1 Review ID:\*\*[ \t]*([^\n]*)/.exec(body || '')?.[1] ?? '').split(' · ')[0].trim();

    return {
        references: [
            ...(text.match(/PRR_[\w-]+/g) ?? []).map(value => ({kind: 'id', value})),
            // A bare number, or the one after `pullrequestreview-`; never a digit run inside a path or an id
            ...[...text.matchAll(/(?:pullrequestreview-|(?<![\w/#-]))(\d+)(?![\w/])/g)].map(match => ({kind: 'databaseId', value: match[1]}))
        ],
        text
    }
}

/**
 * @summary A review node's database id as a string, read from its URL when the node carries none.
 * @param {Object} review
 * @returns {String|null}
 */
function reviewDatabaseId(review) {
    const id = review.databaseId ?? /#pullrequestreview-(\d+)$/.exec(review.url || '')?.[1];

    return id == null ? null : String(id)
}

/**
 * A submitted review's GitHub state as a submission names it, the vocabulary the Round-2 state matrix reads.
 * `APPROVED` is spelled the same in both.
 * @type {Readonly<Object<String, String>>}
 */
const SUBMISSION_STATE_OF_REVIEW = Object.freeze({CHANGES_REQUESTED: 'REQUEST_CHANGES', COMMENTED: 'COMMENT'});
const REVIEW_STATE_OF_SUBMISSION = Object.freeze({APPROVED: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED'});
const SUBMISSION_EVENT_OF_STATE  = Object.freeze({APPROVED: 'APPROVE', REQUEST_CHANGES: 'REQUEST_CHANGES', COMMENT: 'COMMENT'});

/**
 * @summary Validates an ordinary Round 2 against the round it claims to disposition.
 *
 * The body-only tier proves a document is disposition-SHAPED. It cannot prove a disposition occurred,
 * because that is a claim about two documents: a shaped body with a plausible review id and an invented
 * action label passes the shape gate. This is the half that needs the cited review, so it runs where
 * that review is already in hand rather than duplicating a fetch.
 *
 * **Complete, ordered, unchanged.** Each is a distinct evasion. Dropping a row retires an action by
 * omission; reordering breaks the numbering the original review is cited by; rewording is how a
 * demand gets softened into one the author already met. Verbatim is the only comparison that refuses
 * all three, and it is why the template says quoted verbatim rather than summarised.
 *
 * **The state matrix is the other half of the contract.** `STILL_OPEN` means the Round-1 review stays
 * authoritative, which only holds if this round adds no new verdict — so it must be `COMMENT`. An
 * APPROVED round carrying a `STILL_OPEN` silently discharges the item it just declared unresolved,
 * and a REQUEST_CHANGES spends a round the per-family budget does not have.
 *
 * **The dispositioned review is the one the body cites**, never the newest `CHANGES_REQUESTED` on the pull
 * request. With two reviewers requesting changes, the newest RC is the other reviewer's whenever theirs
 * came later, and a correct disposition of one's own round would be refused against their actions.
 *
 * **Both verbs run it.** Editing a submitted review is a second way to post a round, so `update` reads
 * the pull request's reviews with the edited one and leaves that one out: a review is never its own Round 1.
 *
 * @param {Object}   options
 * @param {String}   options.body        The candidate Round-2 body.
 * @param {Object[]} options.reviews     Prior review nodes (`{body, databaseId, id, state, submittedAt, url, author}`).
 * @param {String}   options.state       The state being submitted, as a submission names it: `APPROVED`, `REQUEST_CHANGES` or `COMMENT`.
 * @returns {Object|null} Failure payload, or `null` when the round is a faithful disposition.
 */
function getRound2DispositionRelationFailure({body, reviews, state}) {
    const
        {references, text} = citedRound1Review(body),
        rcs                = (reviews || []).filter(review => review?.state === 'CHANGES_REQUESTED'),
        // Per reference, at most one RC can match. EVERY reference must, and all must match the same one: a link
        // whose label and URL disagree, or ids of two rounds, would otherwise be settled by the order of history
        matched            = references.map(({kind, value}) => rcs.find(review => (kind === 'id' ? review.id : reviewDatabaseId(review)) === value)),
        unmatched          = references.filter((reference, index) => !matched[index]),
        prior              = unmatched.length === 0 && new Set(matched).size === 1 ? matched[0] : null;

    if (rcs.length === 0) {
        return round2RelationFailure([
            'This body declares itself a Round 2, but the pull request carries no submitted',
            '`CHANGES_REQUESTED` review for it to disposition. A first review uses the canonical template.'
        ])
    }

    if (references.length === 0 || unmatched.length > 0) {
        return round2RelationFailure([
            `This Round 2 cites \`${text}\` as its Round-1 review, but`,
            unmatched.length > 0
                ? `${unmatched.map(({value}) => `\`${value}\``).join(', ')} names no \`CHANGES_REQUESTED\` review on the pull request.`
                : 'no review id can be read from it.',
            'Cite the review whose Required Actions the table dispositions: a node id, a database id, or its URL.'
        ])
    }

    if (!prior) {
        return round2RelationFailure([
            `This Round 2 cites \`${text}\` as its Round-1 review,`,
            `and its references name ${new Set(matched).size} different \`CHANGES_REQUESTED\` reviews.`,
            'A link\'s label and its URL, or an id beside a link, must name the same review.'
        ])
    }

    const
        expected           = extractRequiredActions(prior.body),
        {rows, unreadable} = parseRound2DispositionTable(body),
        defects            = [];

    if (expected.length === 0) {
        return round2RelationFailure([
            `The prior \`CHANGES_REQUESTED\` review (${prior.url || prior.id}) lists no Required Actions,`,
            'so there is nothing for an ordinary Round 2 to disposition. Use the follow-up template.'
        ])
    }

    // BEFORE the count, because the count is DERIVED from this parse.
    if (unreadable.length > 0) {
        return templateFailure([
            'A disposition cell could not be read, so this round cannot be matched against the prior one.',
            '',
            ...unreadable.map(cell => `- \`${cell}\` carries a verdict but is not one.`),
            '',
            'The Disposition cell must be exactly `ADDRESSED`, `DEFENDED` or `STILL_OPEN` — no bold, no',
            'trailing prose. Anything you want to say about the disposition goes in the Evidence column.'
        ]);
    }

    if (rows.length !== expected.length) {
        defects.push(`dispositions ${rows.length} action(s) against the prior round's ${expected.length} — every action gets a row, in order`);
    }

    const stripFormat = text => String(text || '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim(),
          collapsePipes = text => String(text || '').replace(/[|\s]+/g, '');

    expected.forEach((action, index) => {
        const row = rows[index];

        if (row && row.action !== action) {
            // The pipe in `action` is the required cause witness so whitespace-only drift never blames escaping.
            const pipeShaped = action.includes('|') && collapsePipes(row.action) === collapsePipes(action);

            defects.push(stripFormat(row.action) === stripFormat(action)
                ? `row ${index + 1} differs from the prior round ONLY in formatting. The quote must be byte-verbatim INCLUDING its markdown, so restore the emphasis exactly as written: "${action}"`
                : pipeShaped
                    ? `row ${index + 1} differs from the prior round ONLY where a pipe sits. A literal \`|\` inside a table cell must be escaped as \`\\|\` — unescaped, it ends the cell, so the byte is lost before this comparison sees it. Escape every pipe in: "${action}"`
                    : `row ${index + 1} reads "${row.action}" where the prior round said "${action}" — carry it verbatim`);
        }
    });

    rows.slice(expected.length).forEach(row => {
        defects.push(`"${row.action}" appears in the table but not in the prior round — an ordinary Round 2 raises nothing new`);
    });

    const stillOpen = rows.some(row => row.disposition === 'STILL_OPEN');

    for (const [failed, text] of [
        [hasRound2MicroReviewMetricsExemption(body) && reviewShape(prior.body || '') !== 'micro', `claims \`N/A — Cycle 1 was Micro-Review\`, but the cited Round-1 review (${prior.url || prior.id}) did not use \`# PR Micro-Review\` — record final \`0-100\` scores and \`[EFFORT_PROFILE]\` under \`${ROUND_2_FINAL_METRICS_HEADING}\``],
        [stillOpen && state !== 'COMMENT', `carries a STILL_OPEN item but submits as ${state} — a STILL_OPEN round keeps the ORIGINAL review authoritative and must be COMMENT, which is also why it spends no budget`],
        [!stillOpen && state === 'REQUEST_CHANGES', 'spends a REQUEST_CHANGES round while dispositioning every prior action — a fully discharged round is APPROVED or COMMENT']
    ]) {
        if (failed) defects.push(text);
    }

    return defects.length === 0 ? null : round2RelationFailure(defects.map(defect => `- This round ${defect}.`));
}

/**
 * @summary Renders a Round-2 relation failure.
 * @param {String[]} lines
 * @returns {Object}
 */
function round2RelationFailure(lines) {
    return templateFailure([
        'Round 2 is a disposition over the prior round, and this body does not match it.',
        '',
        `**Required action**: read \`${REVIEW_TEMPLATES['round-2']}\`,`,
        'then quote each prior Required Action verbatim, in order, with its disposition.',
        '',
        ...lines
    ]);
}

/**
 * @summary Refuses a Round-2 body whose declared Status contradicts its disposition table or leaves a named defect unrouted.
 *
 * Decidable from the body alone (plus optional submitted state on `create`), so dry-run and submit share one gate.
 *
 * @param {String} body               The candidate PR review body.
 * @param {String} [state='APPROVED'] The state a create submits (omitted on dry-run and update).
 * @returns {Object|null} A structured refusal, or `null` when coherent/routed or out of scope.
 */
function getRound2BodyFailure(body, state = 'APPROVED') {
    if (!ROUND_2_H1.test(body)) return null;

    const incoherence = round2Incoherence(body);

    if (incoherence) {
        return templateFailure([
            'This Round 2 contradicts itself: its declared Status and its disposition table disagree.',
            '',
            `- This Round 2 carries ${incoherence}.`,
            '',
            REMEDIES.ROUND_2_STATE_INCOHERENT
        ]);
    }

    const unrouted = state === 'APPROVED' && round2DeclaredStatus(body) === 'approved' && unroutedDefect(body);

    return unrouted ? templateFailure(`This approving Round 2 is refused: ${unrouted}.\n\n${REMEDIES.NAMED_DEFECT_UNROUTED}`) : null;
}

/**
 * @summary Extracts a review's Required Actions as ordered verbatim strings.
 *
 * The canonical and follow-up templates both carry actions as a `- [ ]` checklist under a Required
 * Actions heading, so the checklist IS the action packet. Everything after the heading up to the next
 * one is in scope, because an action's text can wrap. The micro form has no such heading: its checklist
 * sits under the bold `**Findings:**` label and ends at the next column-zero bold label, including bulleted metadata.
 * @param {String} body A prior review body.
 * @returns {String[]} Action texts, in the order the round raised them.
 */
function extractRequiredActions(body) {
    const
        text    = String(body || ''),
        section = text.split(/^#{1,6}[ \t].*Required Actions.*$/im)[1]?.split(/^#{1,6}[ \t]/m)[0] ??
            text.split(/^\*\*Findings:\*\*.*$/im)[1]?.split(/^#{1,6}[ \t]|^(?:[-*][ \t]+)?\*\*[^*\n]+:\*\*/m)[0];

    if (!section) return [];

    return section
        .split('\n')
        .filter(line => /^[ \t]*[-*][ \t]+\[[ x]\]/i.test(line))
        .map(line => line.replace(/^[ \t]*[-*][ \t]+\[[ x]\][ \t]*/i, '').trim())
        .filter(Boolean)
}

const ROUND_2_ROW_LABEL_PATTERN = /^(?:§|#)?[ \t]*(?:RA[ _-]?)?\d+[a-z]?\.?$/i;

/**
 * @summary Parses a Round-2 disposition table in one pass into readable `{action, disposition}` rows and unreadable verdict cells.
 *
 * Splits each row honoring escaped pipes (`\|` restored to `|`), matches the disposition verb cell,
 * strips a bare ordinal label column (`#`, `RA-1a`, `§0`), and on non-matching lines falls back to
 * raw `|` cells to report decorated verdict cells without falsely flagging escaped-pipe evidence cells.
 *
 * @param {String} body Review body markdown.
 * @returns {{rows: Array<{action: String, disposition: String}>, unreadable: String[]}}
 */
function parseRound2DispositionTable(body) {
    const rows       = [],
          unreadable = [];

    for (const line of String(body || '').split('\n')) {
        if (!line.trim().startsWith('|') || !ROUND_2_VERBS.some(verb => line.includes(verb))) continue;

        const cells = line.split(/(?<!\\)\|/).slice(1, -1).map(cell => cell.trim().replace(/\\\|/g, '|')),
              index = cells.findIndex(cell => ROUND_2_VERBS.includes(cell));

        if (index === -1) {
            const rawCells = line.split('|').slice(1, -1).map(cell => cell.trim());

            if (rawCells.some(cell => ROUND_2_VERBS.includes(cell))) continue;

            const badCell = rawCells.find(cell => ROUND_2_VERBS.some(verb => cell.includes(verb)));

            if (badCell) unreadable.push(badCell);
            continue;
        }

        const carried  = cells.slice(0, index).filter(Boolean),
              labelled = ROUND_2_ROW_LABEL_PATTERN.test(carried[0] || '');

        rows.push({
            action     : carried.slice(labelled ? 1 : 0).join(' ').trim(),
            disposition: cells[index]
        });
    }

    return {rows, unreadable};
}

/**
 * @summary Matches an owning-issue citation on a follow-up action line.
 *
 * A bare `#\d+` anywhere on the line is not enough: `line #N` would satisfy it, so any prose number
 * would read as an owner. The reference has to stand as its own token — not glued to a preceding word — which is how an issue is actually cited, and a full
 * issue URL is accepted for the same reason.
 * @type {RegExp}
 */
const ACTION_PACKET_OWNER_PATTERN = /(?:^|[\s([<])#(\d+)\b|\/issues\/(\d+)\b/;

/**
 * @summary Words that turn a following `#N` into a coordinate rather than an owner.
 *
 * `line #N`, `column #N`, `comment #N` — each cites a coordinate rather than a ticket that accepts
 * ownership of work. Listing the coordinate words is narrower than trying to define what an owner IS.
 * @type {RegExp}
 */
const ACTION_PACKET_NON_OWNER_PATTERN = /\b(?:line|lines|col|column|row|page|step|item|note|comment|pr|commit|run|job|attempt|para|paragraph)[ \t]*#\d+/i;

/**
 * @summary Validates an ordinary Round-2 disposition review against its own minimal floor.
 *
 * @param {String} body The candidate PR review body.
 * @returns {Object|null} Validation failure payload, or `null` when valid.
 */
function getRound2PrReviewTemplateValidationFailure(body) {
    const
        missing       = SKELETON_ANCHORS['round-2'].filter(anchor => !body.includes(anchor)),
        declared      = round2DeclaredStatus(String(body || '')),
        needsMetrics  = declared === 'approved' || declared === 'approve+follow-up',
        hasFinalHead  = body.includes(ROUND_2_FINAL_METRICS_HEADING),
        missingMetric = needsMetrics && hasFinalHead && !hasRound2MicroReviewMetricsExemption(body)
            ? metricMisses(unfencedLines(String(body || '')))[0]
            : null,
        defects       = [
            [missing.length > 0, `omits its structural anchors — missing: ${missing.join(', ')}`],
            [!/\*\*Round-1 Review ID:\*\*[ \t]*(?!\[[^\]\n]*\](?!\())[^\s·]/.test(body), 'names no Round-1 review to disposition — `**Round-1 Review ID:**` is absent, empty, or still the template placeholder'],
            [!ORIGIN_SESSION.test(body), 'carries no `Origin Session ID:` line with a full Memory Core UUID on its own line'],
            [!ROUND_2_ROW.test(body), 'dispositions nothing — the table needs one row per Round-1 required action, each marked ADDRESSED, DEFENDED, or STILL_OPEN'],
            [/^[ \t]*[-*][ \t]+\[[ x]\]/im.test(body), 'mints a new action checklist — an ordinary Round 2 carries prior actions in the disposition table and never opens a fresh packet. A STILL_OPEN row keeps the original review authoritative instead'],
            [needsMetrics && !hasFinalHead, `omits \`${ROUND_2_FINAL_METRICS_HEADING}\` — Round-2 \`Approved\` and \`Approve+Follow-Up\` reviews record post-fix evaluation metrics (or \`N/A — Cycle 1 was Micro-Review\`)`],
            [Boolean(missingMetric), `omits or misformats final evaluation metrics (first miss: \`${missingMetric}\`; supply 6 numeric \`0-100\` scores and 1 categorical \`[EFFORT_PROFILE]\`, or \`N/A — Cycle 1 was Micro-Review\` when Cycle 1 used \`# PR Micro-Review\`)`]
        ].filter(([failed]) => failed).map(([, text]) => `- This body ${text}.`);

    if (defects.length === 0) return null;

    return templateFailure([
        'Review body selects the Round-2 disposition format but does not satisfy it.',
        '',
        `**Required action**: read \`${REVIEW_TEMPLATES['round-2']}\` before retrying.`,
        '',
        'Round 2 is a disposition over the Round-1 required actions, quoted verbatim — an anchor block,',
        'the disposition table, and a verdict. If this round needs a premise snapshot or an audit rerun,',
        'it is not an ordinary Round 2: it is a validated Drop+Supersede or a guarded repair-minted',
        're-entry, and both use the follow-up template.',
        '',
        ...defects
    ]);
}

/**
 * @summary Returns a structured validation failure for malformed Micro-Delta review bodies.
 *
 * @param {String} body The candidate Micro-Delta PR review body.
 * @returns {Object|null} Validation failure payload or `null` when valid.
 */
function getMicroDeltaPrReviewTemplateValidationFailure(body) {
    const {invisible, visible} = templateMisses(body, 'micro-delta'),
          missingMicroDelta    = [
              ...invisible,
              ...visible.map(miss => miss.startsWith('Origin Session ID:') ? 'Origin Session ID: Neo Memory Core UUID' : miss)
          ];

    if (missingMicroDelta.length === 0) {
        return null;
    }

    const circuitPath    = '.agents/skills/pr-review/audits/review-cost-circuit-breaker.md';
    const microDeltaPath = REVIEW_TEMPLATES['micro-delta'];

    return templateFailure([
        `Review body attempts the Micro-Delta Review format but does not match the documented circuit-breaker structure.`,
        ``,
        `**Required action**: read \`${PR_REVIEW_SKILL_PATH}\`, \`${circuitPath}\`, and \`${microDeltaPath}\` BEFORE retrying.`,
        ``,
        `Micro-Delta reviews are only valid after semantic review is complete, with only`,
        `mechanical-hygiene or metadata-drift remaining. If a semantic or contract delta exists, use the`,
        `full follow-up review template instead.`,
        ``,
        missingMicroDelta.includes('Origin Session ID: Neo Memory Core UUID')
            ? `Origin-session note: provide the reviewer's Neo Memory Core session UUID, not a harness, task, or transcript identifier.\n`
            : ``,
        `Diagnostic hint: at least one required Micro-Delta state-vector or verdict anchor from \`${microDeltaPath}\` is missing or invalid.`
    ], {
        missing_micro_delta: missingMicroDelta,
        skill              : PR_REVIEW_SKILL_PATH,
        circuitBreaker     : circuitPath,
        template           : microDeltaPath
    });
}

/**
 * @summary Returns a structured validation failure for malformed full/follow-up review bodies.
 *
 * @param {String}  body The candidate PR review body.
 * @param {Object}  [options]
 * @param {Boolean} [options.includeTemplateDiagnostics=false] Include exact skeleton misses for read-only preflight.
 * @param {String}  [options.reviewState] GitHub review state for state-dependent policy checks (`CHANGES_REQUESTED` etc.).
 * @returns {Object|null} Validation failure payload or `null` when valid.
 */
function getCanonicalPrReviewTemplateValidationFailure(body, {includeTemplateDiagnostics = false, reviewState} = {}) {
    const shape                = reviewShape(body),
          {invisible, visible} = templateMisses(body, shape, reviewState);

    if (invisible.length === 0 && visible.length === 0) {
        return null;
    }

    const missingVisible         = [],
          missingPremiseSnapshot = [],
          missingOriginSession   = [],
          policyMisses           = [];

    for (const miss of visible) {
        if (miss.startsWith('[')) {
            missingVisible.push(miss);
        } else if (PREMISE_ANCHORS.some(({label}) => label === miss)) {
            missingPremiseSnapshot.push(miss);
        } else if (miss.startsWith('Origin Session ID:')) {
            missingOriginSession.push('Origin Session ID: Neo Memory Core UUID');
        } else {
            policyMisses.push(miss);
        }
    }

    // Compose a message that guides toward the skill without enumerating invisible anchors.
    // Even the visible-list naming is bounded — at most ONE diagnostic example, not the
    // full list — to reduce the "stuff just these tags" attack surface further.
    const diagnosticAnchor = missingVisible[0] ?? missingPremiseSnapshot[0] ?? missingOriginSession[0] ??
        (invisible.length === 0 ? policyMisses[0] ?? null : null);

    return templateFailure([
        `Review body does not match the pr-review template structure.`,
        ``,
        `**Required action**: read \`${PR_REVIEW_SKILL_PATH}\` BEFORE retrying. The skill points at:`,
        `  - Cycle 1 (full template): \`${REVIEW_TEMPLATES.canonical}\``,
        `  - Cycle N (follow-up template): \`${REVIEW_TEMPLATES['follow-up']}\``,
        ``,
        `Do NOT compose a substitute template or hallucinate section headings. The validator`,
        `checks more structural anchors than this error names. The only reliable path to`,
        `passing is reading the actual template file and following its structure.`,
        missingPremiseSnapshot.length > 0
            ? `\nPremise snapshot note: all four premise fields (incl. **Premise Coherence:**) are REQUIRED. The value-coherence field takes a specific verdict ("coheres: ..." / "conflicts: ...") OR a scoped "N/A — no value-surface (scope: ...)" for a trivial PR.`
            : ``,
        missingOriginSession.length > 0
            ? `\nOrigin-session note: provide the reviewer's Neo Memory Core session UUID, not a harness, task, or transcript identifier.`
            : ``,
        diagnosticAnchor
            ? `\nDiagnostic hint: at least one recognized anchor like \`${diagnosticAnchor}\` is missing.`
            : `\nDiagnostic hint: visible metric tags appear present but the structural template anchors do not.`
    ], {
        // `missing_visible` lists the named-in-message visible misses. Invisible misses
        // are intentionally NOT enumerated in the response body — even programmatic
        // callers should be nudged toward the skill rather than the anchor list.
        missing_visible         : missingVisible,
        missing_origin_session  : missingOriginSession,
        missing_premise_snapshot: missingPremiseSnapshot,
        skill                   : PR_REVIEW_SKILL_PATH,
        template                : REVIEW_TEMPLATES.canonical,
        ...(includeTemplateDiagnostics ? {missing_template_skeleton: SKELETON_ANCHORS[shape].filter(anchor => invisible.includes(anchor))} : {})
    });
}

/**
 * @summary Returns a structured validation failure for malformed Micro-Review bodies.
 *
 * @param {String} body The candidate Micro-Review body.
 * @returns {Object|null} Validation failure payload or `null` when valid.
 */
function getMicroReviewTemplateValidationFailure(body) {
    const {invisible, visible} = templateMisses(body, 'micro'),
          missing              = [...invisible, ...visible.map(miss => `${miss} (the blast-class assertion)`)];

    if (missing.length === 0) {
        return null;
    }

    return templateFailure([
        `Review body attempts the Micro-Review format but does not match its minimal shape.`,
        ``,
        `The Micro-Review (Cycle-1, blast-scaled per pr-review-guide §6.4) is for a MECHANICAL PR with`,
        `no architectural concept to teach (test / config-leaf / behavior-preserving), ANY size — so no`,
        `\`[ARCH_ALIGNMENT]\` / \`[RETROSPECTIVE]\` graph-ingestion is lost (the gate that keeps the concept-graph`,
        `fed). It needs only: the header, **Class:** (asserting micro | contained | mechanical), **Verdict:**,`,
        `**Glance:** (the premise + correctness check), and the canonical \`- **Origin Session ID:** <uuid>\``,
        `line. A concept-bearing PR — touches an ADR / new abstraction / consumed contract / security /`,
        `migration — uses the full template instead, regardless of size. Template: ${REVIEW_TEMPLATES.micro}`
    ], {
        missing_micro_review: missing,
        skill               : PR_REVIEW_SKILL_PATH
    });
}

/**
 * @summary Classifies exact Drop+Supersede intent and its structural completeness contract.
 *
 * This deliberately validates structure, not the truth of the cited evidence. Exact decision
 * lines avoid treating the unfilled template's option list as a terminal verdict.
 *
 * @param {String} body Review body.
 * @returns {{intent: Boolean, valid: Boolean, disposition: String, missing: String[]}}
 */
function classifyDropSupersedeReview(body) {
    const lines          = body.split('\n').map(line => line.trim()),
          statusIntent   = lines.includes('**Status:** Drop+Supersede'),
          decisionIntent = lines.includes('- **Decision**: Drop+Supersede');

    if (!statusIntent && !decisionIntent) {
        return {intent: false, valid: false, disposition: '', missing: []};
    }

    const field = label => {
              const prefix = `- **${label}:**`,
                    line   = lines.find(candidate => candidate.startsWith(prefix));

              return line ? line.slice(prefix.length).trim() : '';
          },
          disposition = field('Disposition'),
          missing     = [
              ...(!statusIntent || !decisionIntent ? ['Status + Decision: Drop+Supersede'] : []),
              ...(!DROP_SUPERSEDE_KINDS.includes(disposition) ? ['Disposition: implementation-off | ticket-prescription-off | ticket-premise-dead'] : []),
              ...DROP_SUPERSEDE_FIELDS.filter(label => {
                  const value = field(label);
                  return !value || /^\[.*\]$/.test(value) || /^(?:todo|tbd)$/i.test(value);
              }),
              ...(isMicroDelta(body) ? ['Drop+Supersede requires the full or follow-up review template'] : [])
          ];

    return {intent: true, valid: missing.length === 0, disposition, missing};
}

/**
 * @summary Returns a structured failure when a terminal Drop+Supersede body is incomplete.
 * @param {String} body Review body.
 * @returns {Object|null} Validation failure or `null`.
 */
function getDropSupersedeValidationFailure(body) {
    const classification = classifyDropSupersedeReview(body);

    if (!classification.intent || classification.valid) return null;

    return failEnvelope(
        'DROP_SUPERSEDE_CONTRACT_VALIDATION_FAILED',
        'Drop+Supersede Contract Validation Failed',
        'A Drop+Supersede verdict must carry the disposition, source-coordinate falsifiers, salvage map, successor landing pad, and successor map citation defined by pr-review §9.',
        {
            missing_drop_supersede: classification.missing,
            skill                 : PR_REVIEW_SKILL_PATH,
            template              : REVIEW_TEMPLATES[isMicroDelta(body) ? 'micro-delta' : 'follow-up']
        }
    );
}

/**
 * @summary Returns the selected review-template validation failure, if any.
 *
 * Dispatches on the policy's `reviewShape`: each light shape has its own validator, and follow-up and
 * canonical bodies share the full one. The blast-scaled tiers (micro, Micro-Delta) fail SAFE toward
 * accept with a minimal floor; the full validator keeps validating heavy.
 *
 * @param {String} body The candidate PR review body.
 * @param {Object}  [options]
 * @param {Boolean} [options.includeTemplateDiagnostics=false] Include exact skeleton misses for read-only preflight.
 * @returns {Object|null} Validation failure payload or `null` when valid.
 */
function getPrReviewTemplateValidationFailure(body, options) {
    const validate = {
        micro        : getMicroReviewTemplateValidationFailure,
        'micro-delta': getMicroDeltaPrReviewTemplateValidationFailure,
        'round-2'    : getRound2PrReviewTemplateValidationFailure
    }[reviewShape(body)] || getCanonicalPrReviewTemplateValidationFailure;

    return validate(body, options) || getDropSupersedeValidationFailure(body)
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAcknowledgedRequestChangesDisposition(value, headRefOid) {
    if (typeof value !== 'string') return false;

    const disposition = value.trim();

    if (disposition.startsWith(ACKNOWLEDGED_RC_EVIDENCE_PREFIX)) {
        return disposition.slice(ACKNOWLEDGED_RC_EVIDENCE_PREFIX.length).trim().length > 0
    }

    if (!disposition.startsWith(ACKNOWLEDGED_RC_ADDRESSED_PREFIX)) return false;

    const sha = disposition.slice(ACKNOWLEDGED_RC_ADDRESSED_PREFIX.length).trim();

    return /^[0-9a-f]{7,40}$/i.test(sha) && headRefOid.startsWith(sha)
}

/**
 * @summary Builds the fail-closed response for APPROVED reviews over live request-changes state.
 * The MCP boundary requires explicit reviewer-keyed acknowledgments so approval intent cannot erase an
 * unaddressed `CHANGES_REQUESTED` review by body-template validity alone. Only a later approving,
 * dismissed, or request-changes review from the same reviewer supersedes an earlier `CHANGES_REQUESTED`.
 * @param {Object} options Validation options.
 * @param {Object} [options.acknowledgedRequestChanges] Reviewer-login to disposition map.
 * @param {Number} options.pr_number Pull request number.
 * @param {Object} options.pullRequest PR GraphQL node including review state.
 * @returns {Object|null} Structured validation failure, or `null` when approval can proceed.
 */
function getPrReviewStateValidationFailure({acknowledgedRequestChanges, pr_number, pullRequest}) {
    const headRefOid = pullRequest?.headRefOid,
          reviews    = pullRequest?.reviews?.nodes;

    if (!headRefOid || !Array.isArray(reviews)) {
        return failEnvelope(
            'PR_REVIEW_STATE_VALIDATION_FAILED',
            'PR Review State Validation Failed',
            `Cannot validate live review state for PR #${pr_number}; GitHub did not return headRefOid + review nodes. Refusing to submit APPROVED review.`
        );
    }

    const latestByReviewer = new Map(),
          submittedMs      = review => Date.parse(review?.submittedAt || '') || 0;

    [...reviews]
        .filter(review => review?.author?.login && review?.commit?.oid === headRefOid && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state))
        .sort((a, b) => submittedMs(a) - submittedMs(b))
        .forEach(review => latestByReviewer.set(review.author.login, review));

    const outstanding = [...latestByReviewer.values()]
        .filter(review => review.state === 'CHANGES_REQUESTED')
        .map(review => ({
            reviewer   : review.author.login,
            state      : review.state,
            commitOid  : review.commit?.oid,
            submittedAt: review.submittedAt,
            url        : review.url,
            databaseId : review.databaseId
        }));

    if (!outstanding.length) return null;

    const ack     = isPlainObject(acknowledgedRequestChanges) ? acknowledgedRequestChanges : null,
          missing = [],
          invalid = [];

    for (const {reviewer} of outstanding) {
        if (!ack || !Object.hasOwn(ack, reviewer)) {
            missing.push(reviewer);
        } else if (!isAcknowledgedRequestChangesDisposition(ack[reviewer], headRefOid)) {
            invalid.push(reviewer);
        }
    }

    if (!missing.length && !invalid.length) return null;

    const reviewerList = outstanding
        .map(({reviewer, submittedAt, url}) => `@${reviewer}${submittedAt ? ` at ${submittedAt}` : ''}${url ? ` (${url})` : ''}`)
        .join(', ');

    return failEnvelope(
        'PR_REVIEW_STATE_VALIDATION_FAILED',
        'PR Review State Validation Failed',
        [
            `Cannot create APPROVED review on PR #${pr_number} while current head ${headRefOid} has outstanding CHANGES_REQUESTED review(s): ${reviewerList}.`,
            `Before retrying, follow pr-review §9.1 Reviewer-Yield: either address the request-changes at the current head or provide superior empirical evidence.`,
            `Pass acknowledgedRequestChanges as an object mapping each RC reviewer login to '${ACKNOWLEDGED_RC_ADDRESSED_PREFIX}${headRefOid.slice(0, 12)}' or '${ACKNOWLEDGED_RC_EVIDENCE_PREFIX} <specific evidence>'.`,
            missing.length ? `Missing acknowledgment(s): ${missing.map(reviewer => `@${reviewer}`).join(', ')}.` : null,
            invalid.length ? `Invalid acknowledgment disposition(s): ${invalid.map(reviewer => `@${reviewer}`).join(', ')}.` : null
        ].filter(Boolean).join(' '),
        {headRefOid, reviewDecision: pullRequest.reviewDecision, outstandingRequestChanges: outstanding}
    );
}

/**
 * @summary Validates demanded action items for stateless COMMENT and APPROVE paths in a single scan.
 *
 * A `COMMENTED` review may never mint new required-action items (`PR_REVIEW_ACTION_PACKET_REFUSED`).
 * An `APPROVED` review's follow-up items must each cite an independent owning issue that is neither a
 * coordinate (`line #N`) nor one of this PR's own `closeTargets` (`PR_REVIEW_FOLLOW_UP_OWNERSHIP_FAILED`),
 * returning the distinct cited owner numbers when valid.
 *
 * @param {Object}        options
 * @param {String}        options.body           Incoming review body.
 * @param {String}        options.reviewState    GitHub review state (`'APPROVED'` | `'COMMENTED'` | other).
 * @param {Number[]}      [options.closeTargets] Issue numbers this PR closes; each is a non-owner.
 * @param {Number|String} options.subject        PR number or review id, for the message.
 * @returns {{failure: Object|null, ownerNumbers: Number[]}}
 */
function getDemandPacketFailure({body, reviewState, closeTargets = [], subject}) {
    if (reviewState !== 'COMMENTED' && reviewState !== 'APPROVED') {
        return {failure: null, ownerNumbers: []};
    }

    const demanded = demandedActionItems(body);

    if (reviewState === 'COMMENTED') {
        if (demanded.length === 0) return {failure: null, ownerNumbers: []};

        return {
            ownerNumbers: [],
            failure     : failEnvelope(
                'PR_REVIEW_ACTION_PACKET_REFUSED',
                'PR Review Action Packet Validation Failed',
                [
                    `This COMMENT on ${subject} raises ${demanded.length} new required-action item(s).`,
                    'A COMMENT carries a disposition over EXISTING actions; it does not open a new packet, in any budget state —',
                    'otherwise the ordinary round stays avoidable by never choosing the REQUEST_CHANGES state.',
                    'Submit the first demand round as REQUEST_CHANGES (which spends your family\'s ordinary round), post the',
                    'disposition (STILL_OPEN preserves the original review\'s authority), APPROVE when merge-safe, or one',
                    'validated Drop+Supersede. A fresh finding after the round is spent is accepted risk, or a ticket you own.'
                ].join(' '),
                {demandedActionItems: demanded.length}
            )
        };
    }

    const owners       = new Set();
    let   unownedCount = 0;

    for (const item of demanded) {
        const match  = !ACTION_PACKET_NON_OWNER_PATTERN.test(item) && ACTION_PACKET_OWNER_PATTERN.exec(item),
              number = match ? Number(match[1] ?? match[2]) : null;

        if (!match || closeTargets.includes(number)) {
            unownedCount++;
        } else {
            owners.add(number);
        }
    }

    if (unownedCount === 0) return {failure: null, ownerNumbers: [...owners]};

    return {
        ownerNumbers: [],
        failure     : failEnvelope(
            'PR_REVIEW_FOLLOW_UP_OWNERSHIP_FAILED',
            'PR Review Follow-Up Ownership Validation Failed',
            [
                `This APPROVE on ${subject} carries ${unownedCount} required-action item(s) that name no INDEPENDENT owning issue.`,
                'Plain APPROVE is the default merge-safe terminal outcome. If the work is genuinely required it belongs to a',
                'ticket someone owns, and the item must cite that ticket as its own reference (`#N` or an issue URL) — a',
                'coordinate such as `line #42` names a place, and this PR\'s own close target names work the merge is about',
                'to call finished. If it is not worth an independent ticket it is accepted risk, and does not belong in an',
                'approval\'s action list at all.'
            ].join(' '),
            {unownedFollowUpItems: unownedCount}
        )
    };
}

/**
 * @summary Refuses an approval whose cited follow-up owner does not exist, or is already closed.
 *
 * I defended leaving this out on the grounds that admission must not make network round trips — the
 * budget resolves the reviewer login from a startup cache for exactly that reason. @neo-gpt held that
 * admission is the right layer and demonstrated why at the exact head: a closed issue and a
 * nonexistent one both satisfied the lexical check and reached the mutation. A reference that resolves
 * to nothing is not ownership, and an approval is the last moment anyone looks.
 *
 * The cost objection dissolves rather than being overruled. The lookup is ONE batched request for any
 * number of citations, and it is issued **only when the approval actually carries follow-up items** —
 * so a plain APPROVE, the default and by far the common case, still performs zero extra work.
 *
 * Fails OPEN on an unreadable answer, deliberately and in the opposite direction from the budget's
 * refusals. This gate sits on the merge-safe terminal: refusing an approval because GitHub hiccuped
 * blocks the path the whole contract is trying to make reachable, while admitting an unverifiable
 * citation leaves work owned-on-paper that the post-submit audit can still surface. Only a definite
 * answer — the issue is absent, or its state is `CLOSED` — refuses.
 *
 * @param {Object}   options
 * @param {String}   options.body      Incoming review body.
 * @param {Number[]} options.numbers   Cited owner issue numbers.
 * @param {Object}   options.states    `{[number]: 'OPEN'|'CLOSED'|null}` as resolved from GitHub.
 * @param {String}   options.subject   PR number or review id, for the message.
 * @returns {Object|null} Failure payload, or null when every citation resolves to an open issue.
 */
function getFollowUpOwnerResolutionFailure({numbers, states, subject}) {
    const missing = numbers.filter(number => states[number] === null || states[number] === undefined),
          closed  = numbers.filter(number => states[number] === 'CLOSED');

    if (missing.length === 0 && closed.length === 0) return null;

    return failEnvelope(
        'PR_REVIEW_FOLLOW_UP_OWNERSHIP_FAILED',
        'PR Review Follow-Up Ownership Validation Failed',
        [
            `This APPROVE on ${subject} cites follow-up owners that do not accept work:`,
            missing.length ? `no such issue — ${missing.map(number => `#${number}`).join(', ')}.` : '',
            closed.length  ? `already closed — ${closed.map(number => `#${number}`).join(', ')}.` : '',
            'A citation that resolves to nothing, or to finished work, is not ownership — it is the appearance of it,',
            'recorded at the last moment anyone looks. File the follow-up, cite the open issue, or drop the item and',
            'accept the risk.'
        ].filter(Boolean).join(' '),
        {unresolvedFollowUpOwners: [...missing, ...closed]}
    );
}

/**
 * @summary Reads the close targets a PR body declares, so a follow-up cannot cite one as its owner.
 * @param {String} body PR body.
 * @returns {Number[]} Issue numbers named by a standalone close keyword.
 */
function collectPrCloseTargets(body) {
    return [...String(body || '').matchAll(/^[ \t]*(?:Resolves|Closes|Fixes)[ \t]+#(\d+)/gim)].map(match => Number(match[1]))
}

function getReviewBudgetFailure(pr_number, message, audit = {}) {
    return failEnvelope('PR_REVIEW_BUDGET_VALIDATION_FAILED', 'PR Review Budget Validation Failed', message, {
        // `COMMENT` is qualified rather than listed bare. @neo-kimi-phoebe's reading was that the
        // overflow valve lived in this very message: it named the channel that skipped the budget, so
        // the refusal doubled as directions to the way around itself.
        permittedNextStates: ['APPROVED', 'COMMENT carrying the disposition over the existing actions', 'validated Drop+Supersede'],
        reviewBudget       : audit,
        pr_number
    });
}

/**
 * @summary Parses a repair-minted re-entry receipt out of an override disclosure.
 *
 * The exceptional second round exists for exactly one situation: a defect that did NOT exist, or was
 * undiscoverable, at the head the Round-1 review saw — and that the author's own repair created or exposed.
 * "I noticed it later" is not that situation, and free prose cannot tell the two apart. So the receipt
 * names four things and each is checked against something outside the sentence:
 *
 * - `old-head` must be a head some prior review was actually submitted against. This is the clause
 *   that makes the receipt falsifiable rather than merely well-formed: it is verified against the PR's
 *   own review population, so a receipt cannot invent the history it claims to have reviewed.
 * - `new-head` must differ from `old-head`. A re-entry across an unchanged head describes no repair.
 * - `prior-fact` states what about the old head made the defect nonexistent or undiscoverable.
 * - `repair-coordinate` names where the repair created or exposed it.
 *
 * Deliberately not a free-text reason with a length rule. A single-line non-empty check accepts
 * "release safety exception", which asserts nothing checkable and is indistinguishable from the
 * ordinary later discovery this clause refuses.
 * @param {String} reason Trimmed single-line disclosure.
 * @param {String[]} priorHeads Commit oids that prior submitted reviews were made against.
 * @param {String} currentHead The PR head this review is being submitted against.
 * @returns {{valid: Boolean, missing: String[], fields: Object, failure: String|null}}
 */
function parseRepairMintedReceipt(reason, priorHeads = [], currentHead = '') {
    const
        fields  = {},
        pattern = /(old-head|new-head|prior-fact|repair-coordinate)\s*:\s*([^|]+)/g;

    for (const match of reason.matchAll(pattern)) fields[match[1]] = match[2].trim();

    const missing = ['old-head', 'new-head', 'prior-fact', 'repair-coordinate'].filter(key => !fields[key]),
          fail    = failure => ({valid: false, missing, fields, failure});

    if (missing.length) return fail(null);

    const failure = [
        [fields['old-head'] === fields['new-head'], 'old-head and new-head are identical, so the receipt describes no repair between them.'],
        [priorHeads.length === 0, 'No prior review head is recorded for this family, so the receipt\'s old-head cannot be corroborated. Refusing rather than accepting an uncheckable causal claim.'],
        [!priorHeads.includes(fields['old-head']), `old-head ${fields['old-head']} matches no head THIS family submitted a prior review against (${priorHeads.join(', ')}).`],
        [Boolean(currentHead && fields['new-head'] !== currentHead), `new-head ${fields['new-head']} is not the head under review (${currentHead}); a repair-minted re-entry is bound to the repaired head.`]
    ].find(([failed]) => failed)?.[1] ?? null;

    return failure ? fail(failure) : {valid: true, missing: [], fields, failure: null};
}

/**
 * @summary Appends a machine-greppable review-budget audit block to a review body.
 * @param {String}                 body   Validated review body.
 * @param {String}                 marker Canonical budget marker line.
 * @param {Array<[String,String]>} fields `[label, auditKey]` descriptor pairs.
 * @param {Object}                 audit  Review-budget audit payload.
 * @returns {String}
 */
function appendReviewBudgetAuditBlock(body, marker, fields, audit) {
    return [body.trimEnd(), '', '---', marker, ...fields.map(([label, key]) => `- ${label}: ${audit[key]}`)].join('\n');
}

/**
 * @summary Returns machine-owned review-budget audit fields found in the supplied lines.
 * @param {String[]} lines Review-body lines to inspect.
 * @returns {String[]} Reserved audit-field labels present in the lines.
 */
function getReviewBudgetAuditFields(lines) {
    return REVIEW_BUDGET_AUDIT_FIELDS.filter(label =>
        lines.some(line => line.trim().startsWith(`- ${label}:`))
    )
}

/**
 * @summary Captures the exact machine-owned review-budget suffix and rejects ambiguous duplicates.
 * @param {String} body Review body.
 * @returns {{auditFieldsOutsideTail: String[], managedCount: Number, overrideCount: Number, structureValid: Boolean, tail: String}}
 */
function getReviewBudgetAuditSnapshot(body) {
    const lines         = body.replace(/\r\n/g, '\n').split('\n'),
          markerIndices = marker => lines.flatMap((line, index) => line.trim() === marker ? [index] : []);
    const managedIndices  = markerIndices(BUDGET_MANAGED);
    const overrideIndices = markerIndices(BUDGET_OVERRIDE);
    const allIndices      = [...managedIndices, ...overrideIndices];
    const markersFramed   = allIndices.every(index => index > 0 && lines[index - 1].trim() === '---');
    const ordered         = overrideIndices.length === 0 ||
        managedIndices.length === 1 && overrideIndices[0] < managedIndices[0];
    const structureValid = managedIndices.length <= 1 && overrideIndices.length <= 1 &&
        (overrideIndices.length === 0 || managedIndices.length === 1) && markersFramed && ordered;
    const firstBlockLine         = allIndices.length > 0 ? Math.max(0, Math.min(...allIndices) - 1) : -1;
    const prefixLines            = firstBlockLine >= 0 ? lines.slice(0, firstBlockLine) : lines;
    const auditFieldsOutsideTail = allIndices.length === 0 ? [] : getReviewBudgetAuditFields(prefixLines);

    return {
        auditFieldsOutsideTail,
        managedCount : managedIndices.length,
        overrideCount: overrideIndices.length,
        structureValid,
        tail         : firstBlockLine >= 0 ? lines.slice(firstBlockLine).join('\n').trimEnd() : ''
    }
}

/**
 * @summary Renders the audit-immutability refusal from the condition that actually fired.
 *
 * The guard is load-bearing and stays: editing a submitted review is a second way to raise a packet,
 * and until it ran here the create-side guards could be walked around entirely. What was wrong was
 * the message. It named three abstract categories and never the concrete cause, and the cost was
 * measured — a reviewer hitting it concluded the capability did not exist, told the PR author and the
 * operator that a submitted body is immutable to this tool, and fell back to a comment. Two greps on
 * the error string disprove that.
 *
 * The dominant cause deserves its own branch because it is the one nobody can deduce: `create`
 * appends a tail the caller never wrote, so a caller resubmitting their OWN edited body is refused
 * for omitting bytes they have never seen. Naming it is safe — the remedy is mechanical, and a
 * mechanical remedy cannot be gamed the way an anchor name can.
 *
 * @param {Object} options
 * @param {Object} options.currentAudit    Snapshot of the submitted body.
 * @param {Object} options.incomingAudit   Snapshot of the candidate body.
 * @param {String[]} options.markerChanges Marker-level differences.
 * @param {String[]} options.auditFieldChanges Field-level differences.
 * @param {Boolean} options.terminalChanged Whether ordinary/Drop+Supersede classification moved.
 * @returns {String}
 */
function buildReviewBudgetAuditRefusal({currentAudit, incomingAudit, markerChanges, auditFieldChanges, terminalChanged}) {
    const headline = 'A submitted review update cannot change review-budget provenance, audit fields, or ordinary-versus-Drop+Supersede classification.';

    // The unguessable case, and by far the most common: the tail is simply absent from the update.
    if (currentAudit.tail && !incomingAudit.tail) {
        return [
            headline,
            '',
            'Body edits ARE supported. What happened: `create` appended a machine-owned tail your body',
            'never contained, and this update omits it — so the round-trip check reads the omission as',
            'an audit-field change.',
            '',
            'Re-fetch the current review body, edit only the content ABOVE the `---` marker, and resubmit',
            'with this tail unchanged:',
            '',
            ...currentAudit.tail.split('\n').map(line => `    ${line}`)
        ].join('\n')
    }

    const causes = [
        [terminalChanged, 'The ordinary/Drop+Supersede classification differs between the submitted review and this update. A terminal verdict is a different packet, not an edit of an ordinary one — post it as its own review.'],
        [!currentAudit.structureValid || !incomingAudit.structureValid, 'The machine-owned tail is malformed. It must appear once, immediately after a `---` line, with any override marker before the managed marker.'],
        ...markerChanges
            .filter(marker => marker !== 'machine-owned-tail-structure')
            .map(marker => [true, `\`${marker}\` appears a different number of times than in the submitted review. It must round-trip exactly once.`]),
        [currentAudit.auditFieldsOutsideTail.length > 0 || incomingAudit.auditFieldsOutsideTail.length > 0, 'Audit fields appear OUTSIDE the machine-owned tail. They belong only inside it, below the `---` marker.']
    ].filter(([cond]) => cond).map(([, text]) => `- ${text}`);

    if (auditFieldChanges.includes('machine-owned-tail') && causes.length === 0) {
        causes.push('- The machine-owned tail differs from the submitted review\'s. Resubmit it byte-identical; edit only the content above the `---` marker.');
    }

    return [headline, '', ...causes].join('\n');
}

/**
 * @summary Rejects caller-authored review-budget provenance before a review CREATE reaches GitHub.
 * @param {String} body Candidate review body.
 * @returns {Object|null} Structured validation failure or `null` when no reserved provenance exists.
 */
function getReviewBudgetCreateAuditValidationFailure(body) {
    const lines                          = body.replace(/\r\n/g, '\n').split('\n');
    const snapshot                       = getReviewBudgetAuditSnapshot(body);
    const reservedReviewBudgetProvenance = [
        ...(snapshot.managedCount > 0 ? [BUDGET_MANAGED] : []),
        ...(snapshot.overrideCount > 0 ? [BUDGET_OVERRIDE] : []),
        ...getReviewBudgetAuditFields(lines)
    ];

    if (reservedReviewBudgetProvenance.length === 0) return null;

    return failEnvelope(
        'PR_REVIEW_BUDGET_AUDIT_RESERVED',
        'PR Review Budget Audit Validation Failed',
        'A review CREATE body cannot supply service-owned review-budget provenance. Remove the reserved marker or audit fields; manage_pr_review appends the canonical receipt when applicable.',
        {reservedReviewBudgetProvenance}
    );
}

/**
 * @summary Recognizes a submitted Request Changes review even after GitHub dismisses it.
 * @param {Object} review GitHub pull-request review projection.
 * @returns {Boolean} Whether the review consumed a Request Changes slot.
 */
function isSubmittedRequestChangesReview(review) {
    if (review?.state === 'CHANGES_REQUESTED') return true;
    if (review?.state !== 'DISMISSED') return false;

    const body  = review?.body || '';
    const lines = body.split('\n').map(line => line.trim());

    return body.includes(BUDGET_MANAGED) ||
        body.includes(BUDGET_OVERRIDE) ||
        BUDGET_BYPASS.test(body) ||
        lines.includes('**Status:** Request Changes') ||
        lines.includes('- **Decision**: Request Changes') ||
        classifyDropSupersedeReview(body).intent
}

/**
 * @summary Resolves the immutable review-budget cutover from an issue's earliest merged base-branch closer.
 *
 * Issue and pull-request numbers share one GitHub namespace, so the policy ticket cannot also
 * be its activation PR. The issue relationship is the stable source anchor; its earliest valid
 * merged closer remains authoritative even if the issue is later reopened. The policy's
 * `resolveActivation` decides the closer; the gate owns only the issue lookup and the refusals.
 *
 * @param {Object} options Resolution inputs.
 * @param {String} options.activationBaseRefName Required activation PR base branch.
 * @param {Object} options.activationIssue GraphQL activation issue projection.
 * @param {Number} options.activationIssueNumber Configured activation issue number.
 * @param {Number} options.pr_number Reviewed PR number for failure envelopes.
 * @returns {{activationPullRequest: Object|null, failure: Object|null}}
 */
function resolveReviewBudgetActivation({
    activationBaseRefName,
    activationIssue,
    activationIssueNumber,
    pr_number
}) {
    const audit      = {activationBaseRefName, activationIssueNumber},
          references = activationIssue?.closedByPullRequestsReferences,
          fail       = message => ({activationPullRequest: null, failure: getReviewBudgetFailure(pr_number, message, audit)});

    if (!activationIssue?.id) {
        return fail(`Cannot resolve review-budget activation issue #${activationIssueNumber}; refusing REQUEST_CHANGES.`);
    }

    const resolved = resolveActivation({
        base               : activationBaseRefName,
        closingPullRequests: {hasNextPage: references?.pageInfo?.hasNextPage, nodes: references?.nodes, totalCount: references?.totalCount}
    });

    if (resolved.code) {
        return fail(`Cannot prove the complete closing-PR history for review-budget activation issue #${activationIssueNumber}; refusing REQUEST_CHANGES.`);
    }

    return {activationPullRequest: resolved.pullRequest, failure: null}
}

/**
 * @summary Enforces the deterministic post-cutover Request Changes budget before mutation.
 *
 * Every submitted CHANGES_REQUESTED review counts across heads, authors, and later retractions.
 * A structurally complete terminal Drop+Supersede is allowed once. A named override is a durable,
 * disclosed bypass; it is never inferred from role or prose.
 *
 * @param {Object} options Validation inputs.
 * @param {String} options.activatedAt Versioned cohort cutover.
 * @param {Number} options.activationIssueNumber Source issue for the cohort cutover.
 * @param {Number} options.activationPullRequestNumber Merged closing PR that activated the cohort.
 * @param {String} options.body Validated review body.
 * @param {Number} options.ordinaryLimit Ordinary Request Changes ceiling, PER REVIEWER FAMILY.
 * @param {Number} options.pr_number PR number.
 * @param {Object} options.pullRequest GraphQL PR projection.
 * @param {String} [options.reviewBudgetOverrideReason] Named bypass reason.
 * @param {Object} options.reviewer Original authenticated provider actor from this operation.
 * @param {Object} options.familyResolver Qualified temporal reader for this decision's one snapshot.
 * @param {String} options.observedAt Evaluation time for the prospective submission.
 * @returns {{failure: Object|null, body: String, audit: Object|null}}
 */
function validatePrReviewBudget({
    activatedAt,
    activationIssueNumber,
    activationPullRequestNumber,
    body,
    ordinaryLimit,
    pr_number,
    pullRequest,
    reviewBudgetOverrideReason,
    reviewer,
    familyResolver,
    observedAt
}) {
    const activatedMs   = Date.parse(activatedAt || ''),
          createdMs     = Date.parse(pullRequest?.createdAt || ''),
          overrideValid = typeof reviewBudgetOverrideReason === 'string' && !/[\r\n]/.test(reviewBudgetOverrideReason) && reviewBudgetOverrideReason.trim().length > 0,
          override      = {
              provided: reviewBudgetOverrideReason !== undefined,
              valid   : overrideValid,
              reason  : overrideValid ? reviewBudgetOverrideReason.trim() : ''
          },
          baseAudit     = {
              activatedAt,
              activationIssueNumber,
              activationPullRequestNumber,
              createdAt: pullRequest?.createdAt,
              ordinaryLimit
          };
    const refuse                 = (message, failureAudit = baseAudit) => ({failure: getReviewBudgetFailure(pr_number, message, failureAudit), body, audit: null});
    const allowWithOverrideCheck = (outcomeAudit, overrideMessage, {appendManaged = true, failureAudit = outcomeAudit} = {}) => ({
        failure: override.provided ? getReviewBudgetFailure(pr_number, overrideMessage, failureAudit) : null,
        body   : appendManaged ? appendReviewBudgetAuditBlock(body, BUDGET_MANAGED, MANAGED_AUDIT_FIELDS, outcomeAudit) : body,
        audit  : outcomeAudit
    });

    if (!Number.isFinite(activatedMs) || !Number.isInteger(ordinaryLimit) || ordinaryLimit < 1) {
        return refuse('The managed review budget is misconfigured; refusing REQUEST_CHANGES rather than silently disabling the gate.');
    }

    if (!Number.isFinite(createdMs)) {
        return refuse(`Cannot determine the review-budget cohort for PR #${pr_number}; createdAt is missing or invalid.`);
    }

    if (createdMs <= activatedMs) {
        return allowWithOverrideCheck(
            {...baseAudit, applicable: false, outcome: 'grandfathered'},
            'reviewBudgetOverrideReason is only valid when a post-cutover PR has exhausted its ordinary RC budget.',
            {appendManaged: false}
        );
    }

    const reviews = pullRequest?.reviews;

    if (!Array.isArray(reviews?.nodes) || reviews?.pageInfo?.hasPreviousPage !== false ||
        !reviews.nodes.every(review => review && typeof review.body === 'string' && KNOWN_REVIEW_STATES.includes(review.state))) {
        return refuse(`Cannot prove the complete submitted-review history for PR #${pr_number}; refusing REQUEST_CHANGES.`, {...baseAudit, applicable: true});
    }

    const priorRequestChanges = reviews.nodes.filter(isSubmittedRequestChangesReview);
    const priorTerminal       = priorRequestChanges.filter(review => classifyDropSupersedeReview(review?.body || '').valid);

    // WHOSE round is being spent. The budget's unit is the reviewer FAMILY, so the count that matters
    // is this family's own rounds so far — not the PR's total. A global count let one family's exhausted
    // budget silence a family that had never reviewed, and let a family buy extra rounds by rotating
    // identities; both are answered by counting the same way the authority defines membership.
    const reviewerFamily = familyResolver.classifyActor(reviewer, observedAt);
    const grouped        = familyResolver.groupReviews(priorRequestChanges);
    const familyPrior    = reviewerFamily.classified ? (grouped.byFamily[reviewerFamily.family] || 0) : 0;

    const audit = {
        ...baseAudit,
        applicable                   : true,
        submittedRequestChanges      : priorRequestChanges.length,
        priorTerminalDropSupersede   : priorTerminal.length,
        reviewerFamily               : reviewerFamily.family,
        reviewerLogin                : reviewerFamily.login,
        familySubmittedRequestChanges: familyPrior,
        unclassifiedPriorReviewers   : grouped.unclassified.map(entry => entry.login),
        familySource                 : {state: familyResolver.sourceState, code: familyResolver.code,
            version: familyResolver.version ?? null}
    };

    const postAuditRefusal = [
        [!reviewerFamily.classified, audit.familySource.state === 'unavailable'
            ? `The maintainer family source is unavailable (${audit.familySource.code}). Cannot check the review budget for REQUEST_CHANGES.`
            : `The submitting reviewer (${reviewerFamily.login || 'no resolvable login'}) is not a classifiable maintainer family, so this REQUEST_CHANGES cannot be charged to a review budget. Refusing rather than granting an unbounded round.`],
        [grouped.unclassified.length > 0, 'Prior submitted reviews have unresolved historical families. Reconcile the named source or an authorized historical correction; missing history cannot grant another round.'],
        [override.provided && !override.valid, 'reviewBudgetOverrideReason must be a non-empty single line.'],
        [priorTerminal.length > 0, `PR #${pr_number} already has a validated terminal Drop+Supersede review; another REQUEST_CHANGES review would reopen a terminal lane.`]
    ].find(([failed]) => failed);

    if (postAuditRefusal) return refuse(postAuditRefusal[1], audit);

    if (classifyDropSupersedeReview(body).valid) {
        return allowWithOverrideCheck(
            {...audit, outcome: 'terminal-drop-supersede'},
            'A first validated terminal Drop+Supersede is already the budget exception; an override is unnecessary.',
            {failureAudit: audit}
        );
    }

    if (familyPrior < ordinaryLimit) {
        return allowWithOverrideCheck(
            {...audit, outcome: 'within-budget'},
            'reviewBudgetOverrideReason is only valid after the ordinary RC budget is exhausted.',
            {failureAudit: audit}
        );
    }

    if (override.valid) {
        // ONE re-entry, and it is terminal. A family that has already spent its repair-minted round has
        // spent the exception too — otherwise the exception becomes the budget, reachable indefinitely
        // by writing a well-formed receipt each time. Prior re-entries are countable because the
        // override audit is appended durably to the review body it authorized.
        const currentFamilyPriorReviews = priorRequestChanges.filter(review =>
            familyResolver.classifyReviewer(review).family === reviewerFamily.family
        );
        const priorReEntries = currentFamilyPriorReviews.filter(review => (review?.body || '').includes(BUDGET_OVERRIDE));

        if (priorReEntries.length > 0) {
            return refuse(
                `The ${reviewerFamily.family} family has already used its one repair-minted re-entry on PR #${pr_number}. A second is refused: post the terminal disposition, APPROVE when merge-safe, or one validated Drop+Supersede.`,
                {...audit, priorRepairMintedReEntries: priorReEntries.length}
            );
        }

        // Only THIS family's prior review heads. The exception is granted to a family on the strength
        // of what that family reviewed, so corroboration drawn from another family's history would
        // let a reviewer borrow a causal claim they never made.
        const receipt = parseRepairMintedReceipt(
            override.reason,
            currentFamilyPriorReviews.map(review => review?.commit?.oid).filter(Boolean),
            pullRequest?.headRefOid || ''
        );

        if (!receipt.valid) {
            return refuse(
                receipt.failure || `A repair-minted re-entry must name old-head, new-head, prior-fact, and repair-coordinate; missing: ${receipt.missing.join(', ')}. An ordinary later discovery does not qualify — the defect must not have existed, or not have been discoverable, at the head Round 1 reviewed.`,
                {...audit, repairMintedReceipt: receipt.fields}
            );
        }

        const overrideAudit = {...audit, outcome: 'disclosed-override', overrideReason: override.reason, repairMintedReceipt: receipt.fields};

        return {
            failure: null,
            body   : appendReviewBudgetAuditBlock(
                appendReviewBudgetAuditBlock(body, BUDGET_OVERRIDE, OVERRIDE_AUDIT_FIELDS, overrideAudit),
                BUDGET_MANAGED,
                MANAGED_AUDIT_FIELDS,
                overrideAudit
            ),
            audit  : overrideAudit
        }
    }

    return refuse(
        `The ${reviewerFamily.family} family has already spent its ${familyPrior}-of-${ordinaryLimit} ordinary CHANGES_REQUESTED round on PR #${pr_number}. Post the terminal disposition over the existing actions, APPROVED when merge-safe, or one validated Drop+Supersede. Another family's independent round is unaffected by this refusal.`,
        audit
    );
}

/**
 * @summary Builds the guarded `checkout_pull_request` executor.
 *
 * The MCP transport does not carry the caller's current working directory, so the
 * checkout path must be explicit. The returned executor refuses caller-unknown
 * mutations, verifies the supplied path is the git top-level, performs checkout
 * there, and reads back git state for reviewer-side V-B-A.
 *
 * @param {Object}   [options]
 * @param {Function} [options.execFileFn] Injectable command runner for unit tests.
 * @param {String}   [options.projectRoot] Server process repo root used only for refusal diagnostics.
 * @param {Object}   [options.log] Logger with an `error()` method.
 * @returns {Function} Guarded checkout function.
 */
function buildCheckoutPullRequest({
    execFileFn = execFileAsync,
    projectRoot = aiConfig.projectRoot,
    log = logger
} = {}) {
    return async function checkoutPullRequest(options) {
        const {pr_number, repoPath} = typeof options === 'number' ? {pr_number: options} : (options || {});
        const prNumber              = Number(pr_number);

        if (!Number.isInteger(prNumber) || prNumber <= 0) {
            return badRequest("Missing or invalid required argument: 'pr_number' must be a positive integer.");
        }

        const serverRepoPath = path.resolve(projectRoot);

        if (!repoPath) {
            return failEnvelope('CALLER_WORKSPACE_REQUIRED', 'Unsafe checkout refused',
                '`checkout_pull_request` cannot infer the caller workspace over shared MCP transport. Pass `repoPath` equal to the caller workspace git root, or run `gh pr checkout` manually in that workspace.',
                {repoPath: serverRepoPath});
        }

        const normalizedRepoPath = path.resolve(repoPath);
        let gitTopLevel;

        try {
            const {stdout} = await execFileFn('git', ['rev-parse', '--show-toplevel'], {cwd: normalizedRepoPath});
            gitTopLevel = path.resolve(stdout.trim());
        } catch (error) {
            log.error(`Error resolving git top-level for checkout_pull_request repoPath '${normalizedRepoPath}':`, error);
            return failEnvelope('INVALID_REPO_PATH', 'Invalid repoPath',
                `repoPath '${normalizedRepoPath}' is not a readable git worktree root.`,
                {repoPath: normalizedRepoPath, details: error.stderr || error.message});
        }

        if (gitTopLevel !== normalizedRepoPath) {
            return failEnvelope('REPO_PATH_NOT_GIT_ROOT', 'Unsafe checkout refused',
                `repoPath '${normalizedRepoPath}' resolves to git top-level '${gitTopLevel}'. Pass the git top-level explicitly so the checkout target is unambiguous.`,
                {repoPath: normalizedRepoPath, gitTopLevel});
        }

        try {
            const {stdout}      = await execFileFn('gh', ['pr', 'checkout', String(prNumber)], {cwd: gitTopLevel});
            const branchResult  = await execFileFn('git', ['branch', '--show-current'], {cwd: gitTopLevel});
            const headShaResult = await execFileFn('git', ['rev-parse', 'HEAD'], {cwd: gitTopLevel});

            return {
                message : `Successfully checked out PR #${prNumber}`,
                details : stdout.trim(),
                repoPath: gitTopLevel,
                branch  : branchResult.stdout.trim(),
                headSha : headShaResult.stdout.trim()
            };
        } catch (error) {
            log.error(`Error checking out PR #${prNumber}:`, error);
            return failEnvelope('GH_CLI_ERROR', 'GitHub CLI command failed',
                `gh pr checkout ${prNumber} failed with exit code ${error.code}`,
                {repoPath: gitTopLevel, details: error.stderr || error.message});
        }
    };
}

/**
 * @summary Service for interacting with GitHub Pull Requests via the `gh` CLI and GraphQL API.
 *
 * This service acts as a unified interface for Pull Request operations.
 * It combines the `gh` CLI (for operations like `checkout` and `diff`) with
 * the GraphQL API (for metadata retrieval, listing, and conversation history)
 * to provide a comprehensive toolset for managing PRs.
 *
 * @class Neo.ai.services.github-workflow.PullRequestService
 * @extends Neo.core.Base
 * @singleton
 */
class PullRequestService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.PullRequestService'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.PullRequestService',
        /**
         * Issue whose earliest merged closing PR activates deterministic review-budget enforcement.
         * The relationship-derived merge receipt prevents the gate from retroactively freezing PRs
         * opened while the activation lane itself was still under review.
         * @member {Number} reviewBudgetActivationIssueNumber=15257
         */
        reviewBudgetActivationIssueNumber: 15257,
        /**
         * Base branch eligible to supply the activation issue's closing merge receipt.
         * @member {String} reviewBudgetActivationBaseRefName='dev'
         */
        reviewBudgetActivationBaseRefName: 'dev',
        /**
         * Maximum ordinary submitted CHANGES_REQUESTED reviews PER REVIEWER FAMILY on a post-cutover PR.
         *
         * One, not two, and per family rather than per PR. The prior global ceiling of two measured the
         * wrong thing in both directions: one family's two rounds silenced a family that had never
         * reviewed, while a single family could spend both rounds itself and call it a budget. Counting
         * by family makes each family's one comprehensive round independent, which is the shape the
         * terminal-review decision actually describes.
         * @member {Number} reviewBudgetOrdinaryRcLimit=1
         */
        reviewBudgetOrdinaryRcLimit: 1,
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Reads the same readiness sources for a host report without claiming a bound maintainer certificate.
     * @param {Object} options Explicit {repo, prNumber} coordinates.
     * @param {Object} dependencies Internal acquisition and qualified-reader dependencies.
     * @returns {Promise<Object>} Read-only observation; this path never issues a B-prime marker.
     */
    async observeReviewReadiness({repo, prNumber}, dependencies = {}) {
        const target = resolveTarget(repo);
        if (target.error) return {verdict: 'unavailable', blockers: [{code: target.code, message: target.message}]};
        return buildMergeReadinessProjection({prNumber, owner: target.owner, repo: target.repo,
            ...dependencies, identityAssertion: null, requireIdentity: false});
    }

    /**
     * @summary Qualifies a batch of open-PR family summaries from one authenticated fetch and one source revision.
     * @param {Object} options Explicit repository coordinates and bounded list limit.
     * @param {Object} dependencies Internal transport/source seams; no public readiness fields.
     * @returns {Promise<Object[]>} Original provider rows carrying qualified family verdicts or named unavailability.
     */
    async listFamilyReviewSummaries({repo, limit = 30}, dependencies = {}) {
        const target = resolveTarget(repo);
        if (target.error) throw createCodedError(target.code, target.message);
        const operation = await acquireReviewOperation(dependencies);
        const data      = await operation.query(FETCH_FAMILY_REVIEW_SUMMARIES, {owner: target.owner, repo: target.repo, limit});
        const viewer    = normalizeFamilyActor(data?.viewer), rows = data?.repository?.pullRequests?.nodes;
        if (!isBoundUserViewer(viewer) || !Array.isArray(rows)) {
            throw createCodedError('GITHUB_SOURCE_UNBOUND', 'The captured open-PR acquisition is incomplete.');
        }
        const observedAt = new Date(dependencies.now ? dependencies.now() : Date.now()).toISOString();
        const resolver   = await createOperationFamilyResolver({
            readFamilySource: dependencies.readFamilySource, viewer, providerBaseUrl: operation.source.providerBaseUrl, observedAt
        });
        return Promise.all(rows.map(async row => {
            if (!row || typeof row.body !== 'string' || !Array.isArray(row.reviews?.nodes)) {
                throw createCodedError('GITHUB_SOURCE_UNBOUND', 'An open-PR review connection is incomplete.');
            }
            const pr = await buildFamilyReviewSummaryPr(row, {owner: target.owner, repo: target.repo, rest: operation.rest});
            return {...pr, familyVerdict: resolver.resolveVerdict(pr)};
        }));
    }

    /**
     * Checks out a pull request into an explicitly supplied caller workspace.
     *
     * @param {Object|Number} options Object form `{pr_number, repoPath}` or legacy
     *                                positional PR number. Legacy numeric form now
     *                                refuses until a caller workspace is explicit.
     * @returns {Promise<object>} Structured checkout state or an explicit refusal/error.
     */
    async checkoutPullRequest(options) {
        return buildCheckoutPullRequest()(options);
    }

    /**
     * Gets the conversation for a specific pull request, optionally filtered by comment
     * selector to reduce context-fetch cost across review cycles.
     *
     * **Default behavior (no selectors):** returns full conversation — backward compatible
     * with the default full-conversation shape that existing callers depend on.
     *
     * **Selectors (first-match precedence, pick at most one):**
     * - `comment_id` — fetch ONLY the matching comment. Accepts a node ID, numeric database id,
     *   an `issuecomment-N` anchor, or a full comment URL; an unrecognised shape errors. Used for A2A
     *   hand-off: a reviewer posts a comment, mailboxes the `commentId` from the create-path
     *   return shape to the peer, peer fetches just-this-comment for near-zero context cost.
     * - `since_comment_id` — fetch all comments AFTER the one with the given ID (exclusive).
     *   Used for incremental review cycles: agent tracks the last seen commentId and fetches
     *   only what's new. Scales linearly with new-comment volume, not cumulative thread size.
     * - `last_n` — fetch the last N comments. Coarse-grained alternative when comment IDs
     *   aren't tracked. Useful for quick catch-up scans.
     * - `projection: 'merge-readiness'` — returns a source-owned, identity-bound exact-head
     *   readiness observation instead of conversation content. The MCP router injects the
     *   identity assertion; callers cannot supply readiness fields.
     *
     * Selectors are applied client-side after a single GraphQL fetch (the fetch itself already
     * caps at `aiConfig.pullRequest.maxCommentsPerPullRequest`). Server-side pagination
     * optimization is a follow-up concern if empirical volume demands it; for current
     * conversation sizes (up to a few dozen comments) client-side filter is simpler and
     * avoids multi-query cursor choreography.
     *
     * @param {Object|number} options Either a number (backward-compatible `prNumber` positional form)
     *                                or an object with the shape below.
     * @param {number}        options.pr_number         The pull request number (required when object form).
     * @param {string}        [options.projection='conversation'] Response projection.
     * @param {string}        [options.detail='summary'] Merge-readiness only: `'summary'` names each emitted
     *                                                  check once in `checks`; `'full'` adds the per-check
     *                                                  lists (see `summarizeMergeReadinessChecks`).
     * @param {string}        [options.comment_id]      Return only the matching comment; others elided.
     *                                                  Accepts a node ID (current `IC_…` or legacy base64),
     *                                                  the numeric database id, an `issuecomment-N` anchor,
     *                                                  or a full comment URL. An unrecognised shape returns
     *                                                  `MALFORMED_COMMENT_ID`; a well-formed id absent from
     *                                                  the thread returns empty comments. SCOPED: the PR
     *                                                  body is omitted and `bodyOmitted: true` is set.
     * @param {string}        [options.since_comment_id] Return comments strictly after the matching comment
     *                                                  (by createdAt order). Same accepted spellings, and the
     *                                                  same malformed-vs-absent split — the older "callers can
     *                                                  interpret as nothing-new OR id-invalid" ambiguity is
     *                                                  resolved one level up, because invalid now errors.
     * @param {number}        [options.last_n]          Return only the last N comments (by createdAt order).
     *                                                  Also scoped: body omitted, `bodyOmitted: true`.
     * @param {String}        [options.repo]            Optional bare name or owner/name repository target.
     * @param {Object}        [dependencies] Internal source seams for deterministic tests.
     * @param {Function}      [dependencies.query] GitHub GraphQL query function.
     * @param {Function}      [dependencies.rest] GitHub REST request function.
     * @param {Function}      [dependencies.now] Observation-clock function.
     * @returns {Promise<object>} Conversation data or a structured error. A SCOPED request (any selector)
     *          omits the parent body and sets `bodyOmitted: true`; an unscoped request is unchanged.
     *          Payloads are trust-projected: authored nodes carry `authorTrust`, untrusted-author bodies
     *          arrive defanged, and the root carries a `contentTrust` summary (see
     *          `shared/conversationTrust.mjs`).
     */
    async getConversation(options, dependencies = {}) {
        // Accept positional `prNumber` form for backward compatibility.
        // New callers use the object form for filter support.
        const {
            pr_number,
            comment_id,
            since_comment_id,
            last_n,
            projection = 'conversation',
            detail     = 'summary',
            identityAssertion,
            repo
        } = typeof options === 'number'
            ? {pr_number: options}
            : (options || {});

        const target = resolveTarget(repo);

        if (target.error) return target;

        if (!pr_number) {
            return badRequest("Missing required argument: 'pr_number' is required.", 'MISSING_ARGUMENTS');
        }

        if (!['conversation', MERGE_READINESS_PROJECTION].includes(projection)) {
            return badRequest(`Unsupported projection '${projection}'.`, 'INVALID_PROJECTION');
        }

        if (projection === MERGE_READINESS_PROJECTION) {
            if (comment_id || since_comment_id || last_n) {
                return badRequest('Comment selectors cannot be combined with the merge-readiness projection.', 'INCOMPATIBLE_SELECTORS');
            }

            const readiness = await buildMergeReadinessProjection({
                prNumber: pr_number,
                identityAssertion,
                owner   : target.owner,
                repo    : target.repo,
                ...dependencies
            });

            return detail === 'full' ? readiness : summarizeMergeReadinessChecks(readiness);
        }

        const variables = {
            owner      : target.owner,
            repo       : target.repo,
            prNumber   : pr_number,
            maxComments: aiConfig.pullRequest.maxCommentsPerPullRequest
        };

        try {
            const query = dependencies.query || GraphqlService.query.bind(GraphqlService);
            const data  = await query(GET_CONVERSATION, variables);

            // A comment-scoped read answers exactly as before: reviews are omitted before trust
            // projection so neither the payload nor `contentTrust` carries review signals.
            if (hasCommentSelector({comment_id, since_comment_id, last_n})) {
                delete data.repository.pullRequest?.reviews;
            }

            // Trust-project at the read boundary: every authored node gains `authorTrust`,
            // untrusted-author bodies are defanged, the root carries a `contentTrust` summary.
            // Applied before selector filtering so all return paths inherit projected nodes.
            const pullRequest = projectConversationTrust(data.repository.pullRequest, {trustByLogin: await dependencies?.readTrustByLogin?.() ?? dependencies?.trustByLogin});

            return applyCommentSelector(pullRequest, {comment_id, since_comment_id, last_n});
        } catch (error) {
            logger.error(`Error getting conversation for ${target.fullName} PR #${pr_number} via GraphQL:`, error);
            return graphqlError(error.message);
        }
    }

    /**
     * Gets the diff for a specific pull request.
     * @param {Object} options Parameters object
     * @param {number}  options.pr_number  The number of the pull request
     * @param {string}  [options.file]     Optional file path (or comma-separated paths) to filter diff
     * @param {string}  [options.sha]      Optional SHA to diff against instead of live PR head
     * @param {boolean} [options.files_only] If true, return structured JSON with path/additions/deletions
     * @param {String}  [options.repo]     Optional bare name or owner/name repository target.
     * @returns {Promise<string|object>} A promise that resolves to the diff text, file list JSON, or a structured error.
     */
    async getPullRequestDiff(options) {
        const { pr_number, file, sha, files_only, repo } = options || {},
              target                                     = resolveTarget(repo);

        if (target.error) return target;

        const prNumber = parseInt(pr_number, 10);

        if (isNaN(prNumber)) {
            return badRequest("Missing or invalid required argument: 'pr_number'.");
        }

        const run      = (cmd, args) => execFileAsync(cmd, args, {cwd: aiConfig.projectRoot}),
              viewJson = async field => JSON.parse((await run('gh', ['pr', 'view', String(prNumber), '--repo', target.fullName, '--json', field])).stdout),
              fileList = file ? file.split(',').map(f => f.trim()) : null;

        try {
            if (files_only) {
                return { files: (await viewJson('files')).files || [] };
            }

            let diffStdout;

            if (sha) {
                if (!file) return badRequest("The 'sha' parameter requires the 'file' parameter to be provided.");
                if (!/^[0-9a-f]{4,40}$/i.test(sha)) return badRequest("The 'sha' parameter must be a valid git object hash (4-40 hex characters).");

                const {baseRefOid} = await viewJson('baseRefOid');
                ({stdout: diffStdout} = target.fullName === resolveTarget().fullName
                    ? await run('git', ['diff', `${baseRefOid}...${sha}`, '--', ...fileList])
                    : await run('gh', ['api', `repos/${target.owner}/${target.repo}/compare/${baseRefOid}...${sha}`, '-H', 'Accept: application/vnd.github.v3.diff']));
            } else {
                ({stdout: diffStdout} = await run('gh', ['pr', 'diff', String(prNumber), '--repo', target.fullName]));
            }

            if (fileList && !sha) {
                let capturing = false;

                diffStdout = diffStdout.split('\n').filter(line => {
                    if (line.startsWith('diff --git ')) {
                        const parts = line.split(' b/');
                        capturing = parts.length >= 2 && (
                            fileList.includes(parts.slice(1).join(' b/')) ||
                            fileList.includes(parts[0].replace('diff --git a/', ''))
                        );
                    }

                    return capturing;
                }).join('\n');
            }

            return {result: diffStdout};
        } catch (error) {
            logger.error(`Error getting diff for ${target.fullName} PR #${prNumber}:`, error);

            if (error.stderr && (error.stderr.includes('bad object') || error.stderr.includes('unknown revision') || error.stderr.includes('Invalid symmetric difference expression'))) {
                return failEnvelope('SHA_NOT_FOUND', 'SHA not found', `The provided SHA could not be found in the repository: ${error.message}`, {details: error.stderr});
            }

            return failEnvelope('GH_CLI_ERROR', 'GitHub CLI command failed', `Failed to retrieve diff for PR #${prNumber}: ${error.message}`, {details: error.stderr || error.message});
        }
    }

    /**
     * Fetches a list of pull requests from GitHub.
     * @param {object}   [options]                                           The options for listing pull requests
     * @param {number}   [options.limit=aiConfig.pullRequest.defaults.limit] The maximum number of PRs to return
     * @param {string}   [options.state=aiConfig.pullRequest.defaults.state] The state of the pull requests to list (open, closed, merged, all)
     * @param {Number[]} [options.believedOpen]                              Exact PR numbers whose open belief should be falsified
     * @param {String}   [options.repo]                                       Optional bare name or owner/name repository target.
     * @returns {Promise<object>} A promise that resolves to the list of pull requests or a structured error.
     */
    async listPullRequests({
        believedOpen,
        limit = aiConfig.pullRequest.defaults.limit,
        state = aiConfig.pullRequest.defaults.state,
        repo
    } = {}) {
        const target = resolveTarget(repo);

        if (target.error) return target;

        const validationMessage = getBelievedOpenValidationMessage(believedOpen);

        if (validationMessage) {
            return failEnvelope('INVALID_BELIEVED_OPEN', 'Invalid believedOpen input', validationMessage);
        }

        const variables = {owner: target.owner, repo: target.repo, limit, states: state.toUpperCase()};

        try {
            const beliefPlan = believedOpen === undefined
                ? null
                : buildPullRequestsWithBeliefQuery(believedOpen);
            const response = beliefPlan
                ? await GraphqlService.query(beliefPlan.query, variables, {strict: false})
                : await GraphqlService.query(FETCH_PULL_REQUESTS, variables);
            const partialEnvelope = beliefPlan && response && Object.hasOwn(response, 'data'),
                  data            = partialEnvelope ? response.data : response,
                  errors          = partialEnvelope ? response.errors : [];
            const pullRequests = data.repository.pullRequests.nodes.map(normalizePullRequestListItem);

            const result = {count: pullRequests.length, pullRequests};

            if (beliefPlan) {
                result.checkedAt = new Date().toISOString();
                result.belief    = projectBelievedOpen(data.repository, beliefPlan.lookups, errors);
            }

            return result;
        } catch (error) {
            logger.error(`Error fetching pull requests from ${target.fullName} via GraphQL:`, error);
            return graphqlError(error.message);
        }
    }

    /**
     * @summary Dry-run validates a PR review body against the canonical review templates and, when
     * `pr_number` is supplied on a Round-2 body, against the pull request's cited Round-1 review.
     *
     * This is the pre-post lint companion for {@link #managePrReview}: it performs the mechanical
     * body-shape and Round-2 state-coherence validation synchronously when `pr_number` is omitted or
     * the body is not a Round 2, and performs one read-only reviews fetch (`GET_PULL_REQUEST_ID`) to
     * run `getRound2DispositionRelationFailure` when `pr_number` is supplied for a Round-2 body.
     *
     * @param {Object} options
     * @param {String} options.body        Candidate PR review body.
     * @param {Number} [options.pr_number] Optional pull request number for Round-2 carry validation.
     * @param {String} [options.repo]      Optional bare name or `owner/name` repository target.
     * @returns {Object|Promise<Object>} `{valid: true}` on success, or the structured validation
     *                                   failure with `valid: false` and read-only diagnostics.
     */
    validatePrReviewBody({body, pr_number, repo} = {}) {
        const target = resolveTarget(repo);

        if (target.error) return invalidReview(target);
        if (!body) return invalidReview(badRequest("Missing required argument: 'body' is required.", 'MISSING_ARGUMENTS'));

        const debtScan = scanArchitectureDebtRoutes({body, repository: target.fullName});
        if (debtScan.failure) return invalidReview(debtScan.failure);

        const bodyFailure = getPrReviewTemplateValidationFailure(body, {includeTemplateDiagnostics: true}) || getRound2BodyFailure(body);
        if (bodyFailure) return invalidReview(bodyFailure);

        // The asset the body selected: misreporting the applied contract is worse than reporting none.
        const success = {
            valid  : true,
            message: debtScan.numbers.length > 0
                ? 'Review body matches the pr-review template structure and architecture-debt route syntax; live issue and closing-reference verification runs on manage_pr_review.'
                : 'Review body matches the pr-review template structure.',
            skill   : PR_REVIEW_SKILL_PATH,
            template: REVIEW_TEMPLATES[reviewShape(body)]
        };

        if (pr_number === undefined || pr_number === null) return success;
        if (!Number.isInteger(pr_number) || pr_number < 1) {
            return invalidReview(badRequest("Invalid argument: 'pr_number' must be a positive integer."));
        }
        if (!ROUND_2_H1.test(body)) return success;

        return this.#validateRound2PrReviewCarry({body, pr_number, success, target});
    }

    /**
     * @summary Fetches the PR's submitted reviews and validates Round-2 Required-Action carry.
     * @param {Object} options
     * @param {String} options.body      Validated Round-2 review body.
     * @param {Number} options.pr_number Pull request number.
     * @param {Object} options.success   Pre-computed success payload.
     * @param {Object} options.target    Resolved repository target.
     * @returns {Promise<Object>}
     */
    async #validateRound2PrReviewCarry({body, pr_number, success, target}) {
        const state = round2DeclaredStatus(String(body)) === 'comment' ? 'COMMENT' : 'APPROVED';

        try {
            const {pullRequest} = await fetchPullRequestId({
                query                : GraphqlService.query.bind(GraphqlService),
                activationIssueNumber: this.reviewBudgetActivationIssueNumber,
                target,
                prNumber             : pr_number
            });

            if (!pullRequest?.id) {
                return invalidReview(notFound(`Pull request #${pr_number} not found or returned no id.`, 'PR_NOT_FOUND'));
            }

            const relationFailure = getRound2DispositionRelationFailure({body, reviews: pullRequest.reviews?.nodes, state});

            return relationFailure ? invalidReview(relationFailure) : success;
        } catch (error) {
            logger.error(`Error validating PR review on ${target.fullName} PR #${pr_number}:`, error);
            return invalidReview(graphqlError(error.message));
        }
    }

    /**
     * @summary Atomic create or update of a formal GitHub pull request review.
     *
     * Closes the empirically-recurring formal-state gap pattern: agents post substantive review prose via `manage_issue_comment`
     * but forget the second `gh pr review --approve | --request-changes` step to flip
     * GitHub's `reviewDecision` surface, blocking the cross-family review mandate gate
     * per `pull-request §6.1`. This tool routes through the `addPullRequestReview`
     * GraphQL mutation — single call posts the review body AND transitions formal state
     * atomically.
     *
     * **Action: 'create'** — requires `pr_number`, `state`, `body`. Resolves PR node ID,
     * submits review with the given event.
     *
     * **Action: 'update'** — requires `review_id`, `body`. Updates the review's body
     * only; GitHub does not allow changing a submitted review's state via this mutation
     * (dismiss + resubmit is the path, deliberately out of v1 scope).
     *
     * **state → event mapping** (caller surface uses the friendlier `state` enum;
     * the GraphQL mutation requires `PullRequestReviewEvent`):
     *   - `APPROVED`        → `APPROVE`
     *   - `REQUEST_CHANGES` → `REQUEST_CHANGES`
     *   - `COMMENT`         → `COMMENT`
     *
     * An `APPROVED` review of an outside author's pull request must carry one `In plain words:` line (`PLAIN_WORDS_MISSING`).
     *
     * @param {Object} options
     * @param {String} options.action           Either `'create'` or `'update'`.
     * @param {Number} [options.pr_number]      The pull request number (required for `create`).
     * @param {String} [options.state]          Review state (required for `create`): `APPROVED` | `REQUEST_CHANGES` | `COMMENT`.
     * @param {String} options.body             The review body.
     * @param {String} [options.review_id]      The GraphQL node ID of the existing review (required for `update`; PRR_*).
     * @param {Object} [options.acknowledgedRequestChanges] Reviewer-login → disposition map required when approving over live `CHANGES_REQUESTED`.
     * @param {String} [options.reviewBudgetOverrideReason] Single-line durable disclosure for an exceptional post-budget ordinary RC.
     * @param {String} [options.repo]                       Optional bare name or owner/name repository target.
     * @param {Object} [dependencies]                     Bound forge and family-source acquisition, with optional mergeability retry controls.
     * @returns {Promise<Object>} Review payload on success, or structured refusal (`PR_MERGE_CONFLICT` / `PR_MERGEABILITY_UNAVAILABLE` on `APPROVED` when live REST mergeability is conflicting, unavailable, or for a different head; separate pre-submit read).
     *
     * @see Neo.ai.services.github-workflow.queries.mutations.ADD_PULL_REQUEST_REVIEW
     */
    async managePrReview({
        acknowledgedRequestChanges,
        action,
        pr_number,
        head_sha,
        state,
        body,
        review_id,
        reviewBudgetOverrideReason,
        repo
    }, dependencies = {}) {
        const target = resolveTarget(repo);

        if (target.error) return target;

        if (!['create', 'update'].includes(action)) {
            return badRequest("Invalid action. Must be 'create' or 'update'.");
        }

        if (!body) {
            return badRequest("Missing required argument: 'body' is required.", 'MISSING_ARGUMENTS');
        }

        const preflightReviewState = action === 'create' ? REVIEW_STATE_OF_SUBMISSION[state] : 'CHANGES_REQUESTED';
        const preflightDebtScan    = preflightManagePrReviewDebt({action, body, reviewState: preflightReviewState, target});
        if (preflightDebtScan.failure) return preflightDebtScan.failure;

        const bodyFailure = getPrReviewTemplateValidationFailure(body, {reviewState: preflightReviewState}) || getRound2BodyFailure(body, state);
        if (bodyFailure) return bodyFailure;

        if (action === 'create') {
            if (head_sha !== undefined && (typeof head_sha !== 'string' || !/^[0-9a-f]{40}$/i.test(head_sha))) {
                return badRequest("Invalid argument: 'head_sha' must be a 40-character hexadecimal commit SHA.", 'INVALID_HEAD_SHA');
            }
            const expectedReviewedHead = typeof head_sha === 'string' ? head_sha.toLowerCase() : null;
            const event                = SUBMISSION_EVENT_OF_STATE[state],
                  createPreflightFailure =
                      typeof pr_number !== 'number'
                          ? badRequest("Missing required argument for 'create': 'pr_number' (number).", 'MISSING_ARGUMENTS')
                          : !event
                              ? badRequest(`Invalid state '${state}'. Must be one of: ${Object.keys(SUBMISSION_EVENT_OF_STATE).join(', ')}.`)
                              : getReviewBudgetCreateAuditValidationFailure(body)
                                  || (COMMENTED_CLOSURE.test(body) && event !== 'COMMENT' && failEnvelope(
                                      'PR_REVIEW_CLOSURE_STATE_VALIDATION_FAILED',
                                      'PR Review Closure State Validation Failed',
                                      'COMMENTED CLOSURE must be submitted with state COMMENT so the RC2 packet cannot create another ordinary Request Changes review.'
                                  ))
                                  || (classifyDropSupersedeReview(body).intent && event !== 'REQUEST_CHANGES' && failEnvelope(
                                      'DROP_SUPERSEDE_STATE_VALIDATION_FAILED',
                                      'Drop+Supersede State Validation Failed',
                                      'A terminal Drop+Supersede verdict must use state REQUEST_CHANGES; COMMENT and APPROVED cannot carry the one terminal RC exception.'
                                  ));

            if (createPreflightFailure) return createPreflightFailure;

            try {
                const operation                              = await acquireReviewOperation(dependencies);
                const {idData, activationIssue, pullRequest} = await fetchPullRequestId({
                    query: operation.query, activationIssueNumber: this.reviewBudgetActivationIssueNumber, target, prNumber: pr_number
                });
                const pullRequestId = pullRequest?.id;
                if (!pullRequestId) return notFound(`Pull request #${pr_number} not found or returned no id.`, 'PR_NOT_FOUND');

                if (expectedReviewedHead && pullRequest.headRefOid?.toLowerCase() !== expectedReviewedHead) {
                    return failEnvelope(
                        'HEAD_SHA_MISMATCH',
                        'Pull Request Head Moved',
                        `PR #${pr_number} live head is '${pullRequest.headRefOid ?? 'unknown'}', not reviewed head_sha '${expectedReviewedHead}'; no review was created and no merge was attempted. Re-read the new commit before submitting.`,
                        {expectedHeadSha: expectedReviewedHead, observedHeadSha: pullRequest.headRefOid ?? null}
                    );
                }

                const viewer = normalizeFamilyActor(idData?.viewer);
                if (!isBoundUserViewer(viewer)) {
                    throw createCodedError('GITHUB_VIEWER_UNBOUND', 'The captured acquisition did not return an immutable User viewer.');
                }
                const requireIdentity   = typeof dependencies.assertViewer === 'function' || dependencies.identityAssertion !== undefined;
                const identityAssertion = typeof dependencies.assertViewer === 'function'
                    ? await dependencies.assertViewer(viewer)
                    : dependencies.identityAssertion ?? null;

                let reviewBudgetAudit;
                let submissionBody = body;

                if (event === 'APPROVE') {
                    if (plainWordsMissing({body, pullRequest: {authorAssociation: pullRequest.authorAssociation, authorType: pullRequest.author?.__typename}, state: 'APPROVED'})) {
                        return badRequest(REMEDIES.PLAIN_WORDS_MISSING, 'PLAIN_WORDS_MISSING');
                    }

                    const {failure: followUpOwnershipFailure, ownerNumbers} = getDemandPacketFailure({
                        body,
                        reviewState : 'APPROVED',
                        closeTargets: collectPrCloseTargets(pullRequest?.body),
                        subject     : `PR #${pr_number}`
                    });
                    if (followUpOwnershipFailure) return followUpOwnershipFailure;

                    if (ownerNumbers.length > 0) {
                        let states = null;

                        try {
                            const resolved = await operation.query(buildIssueStatesQuery(ownerNumbers), {owner: target.owner, repo: target.repo});
                            states = Object.fromEntries(ownerNumbers.map(number => [number, resolved?.repository?.[`issue${number}`]?.state ?? null]));
                        } catch (error) {
                            logger.warn(`Follow-up owner resolution failed for ${target.fullName} PR #${pr_number}; admitting: ${error.message}`);
                        }

                        const ownerResolutionFailure = states && getFollowUpOwnerResolutionFailure({numbers: ownerNumbers, states, subject: `PR #${pr_number}`});
                        if (ownerResolutionFailure) return ownerResolutionFailure;
                    }

                    const stateValidationFailure = getPrReviewStateValidationFailure({acknowledgedRequestChanges, pr_number, pullRequest});
                    if (stateValidationFailure) return stateValidationFailure;
                } else if (event === 'COMMENT') {
                    const {failure: actionPacketFailure} = getDemandPacketFailure({body, reviewState: 'COMMENTED', subject: `PR #${pr_number}`});
                    if (actionPacketFailure) return actionPacketFailure;
                } else if (event === 'REQUEST_CHANGES') {
                    const {activationPullRequest, failure: activationFailure} = resolveReviewBudgetActivation({
                        activationBaseRefName: this.reviewBudgetActivationBaseRefName,
                        activationIssue,
                        activationIssueNumber: this.reviewBudgetActivationIssueNumber,
                        pr_number
                    });
                    if (activationFailure) return activationFailure;

                    if (!activationPullRequest) {
                        if (reviewBudgetOverrideReason !== undefined) {
                            return getReviewBudgetFailure(
                                pr_number,
                                'reviewBudgetOverrideReason is unavailable before the activation issue has a merged closing PR.',
                                {activationIssueNumber: this.reviewBudgetActivationIssueNumber, applicable: false}
                            )
                        }

                        reviewBudgetAudit = {
                            activatedAt                : null, activationIssueNumber: this.reviewBudgetActivationIssueNumber,
                            activationPullRequestNumber: null, applicable: false, outcome: 'pre-activation'
                        }
                    } else {
                        const observedAt     = new Date(dependencies.now ? dependencies.now() : new Date()).toISOString();
                        const familyResolver = await createOperationFamilyResolver({
                            readFamilySource: dependencies.readFamilySource, viewer, providerBaseUrl: operation.source.providerBaseUrl, observedAt
                        });
                        const budgetValidation = validatePrReviewBudget({
                            activatedAt                : activationPullRequest.mergedAt,
                            activationIssueNumber      : this.reviewBudgetActivationIssueNumber,
                            activationPullRequestNumber: activationPullRequest.number,
                            body,
                            ordinaryLimit              : this.reviewBudgetOrdinaryRcLimit,
                            pr_number,
                            pullRequest,
                            reviewBudgetOverrideReason,
                            reviewer                   : viewer,
                            familyResolver,
                            observedAt
                        });
                        if (budgetValidation.failure) return budgetValidation.failure;

                        reviewBudgetAudit = budgetValidation.audit;
                        submissionBody    = budgetValidation.body
                    }
                }

                // Runs for EVERY state, and after the budget path — the only placement satisfying both
                // constraints. Ahead of budget validation, a template complaint masked the budget's
                // fail-closed refusals. Inside the REQUEST_CHANGES branch, where the fix for that first
                // put it, it became unreachable for every state a valid Round 2 can use — the state
                // matrix forbids REQUEST_CHANGES for a disposition, so the guard existed only in the
                // one state its own rule excludes. @neo-gpt caught that one round after catching the
                // defect it was fixing.
                if (ROUND_2_H1.test(body)) {
                    const relationFailure = getRound2DispositionRelationFailure({body, reviews: pullRequest?.reviews?.nodes, state});
                    if (relationFailure) return relationFailure;
                }

                if (preflightDebtScan.numbers.length > 0) {
                    const debtFailure = await verifyArchitectureDebtRoutes({
                        numbers: preflightDebtScan.numbers, owner: target.owner, prNumber: pr_number,
                        query  : operation.query, repo: target.repo, repository: target.fullName
                    });
                    if (debtFailure) return debtFailure;
                }

                let verifiedCommitOid, branchContext;

                if (event === 'APPROVE') {
                    const admission = await admitMergeablePullRequest({
                        mode           : 'approval',
                        pr_number,
                        target,
                        expectedHeadOid: expectedReviewedHead ?? pullRequest.headRefOid,
                        readRaw        : () => operation.rest('GET', `/repos/${target.fullName}/pulls/${pr_number}`),
                        waitFn         : dependencies.waitFn ?? waitForReviewAdmissionMergeability,
                        attempts       : dependencies.mergeabilityAttempts ?? REVIEW_ADMISSION_MERGEABILITY_ATTEMPTS
                    });
                    if (admission.failure) return admission.failure;

                    if (expectedReviewedHead && admission.headSha?.toLowerCase() !== expectedReviewedHead) {
                        return failEnvelope(
                            'HEAD_SHA_MISMATCH',
                            'Pull Request Head Moved',
                            `PR #${pr_number} live head moved to '${admission.headSha ?? 'unknown'}' before review submission (reviewed head_sha was '${expectedReviewedHead}'); no review was created and no merge was attempted.`,
                            {expectedHeadSha: expectedReviewedHead, observedHeadSha: admission.headSha ?? null}
                        );
                    }

                    verifiedCommitOid = expectedReviewedHead ?? admission.headSha;
                    branchContext     = admission.branchContext;
                }

                const reviewData = await operation.query(ADD_PULL_REQUEST_REVIEW, {
                    pullRequestId, body: submissionBody, event, ...(verifiedCommitOid ? {commitOID: verifiedCommitOid} : {})
                });
                const review = reviewData?.addPullRequestReview?.pullRequestReview;
                if (!review) return graphqlError('addPullRequestReview returned no pullRequestReview node.');

                const autoMerge = event === 'APPROVE'
                    ? (expectedReviewedHead
                        ? await executeApproverMerge({
                            mode           : 'approval',
                            owner          : target.owner,
                            repo           : target.repo,
                            prNumber       : pr_number,
                            verifiedCommitOid,
                            viewer,
                            submittedReview: review,
                            branchContext,
                            readReadiness  : () => buildMergeReadinessProjection({
                                prNumber        : pr_number,
                                identityAssertion,
                                owner           : target.owner,
                                repo            : target.repo,
                                query           : operation.query,
                                rest            : operation.rest,
                                source          : operation.source,
                                readFamilySource: dependencies.readFamilySource,
                                requireIdentity,
                                ...(dependencies.now ? {now: dependencies.now} : {})
                            }),
                            rest           : operation.rest,
                            ...(dependencies.isEnabled ? {isEnabled: dependencies.isEnabled} : {}),
                            ...(dependencies.readRemoteSwitch ? {readRemoteSwitch: dependencies.readRemoteSwitch} : {}),
                            ...(dependencies.approverMergeWaitFn || dependencies.waitFn
                                ? {waitFn: dependencies.approverMergeWaitFn ?? dependencies.waitFn}
                                : {})
                        })
                        : buildHeadShaRequiredReceipt({prNumber: pr_number, head: verifiedCommitOid}))
                    : null;

                const machineOwnedTail = getReviewBudgetAuditSnapshot(submissionBody).tail;

                return buildReviewMutationResult(`Successfully created ${review.state} review on PR #${pr_number}`, review, {
                    databaseId: review.databaseId,
                    ...(autoMerge ? {autoMerge} : {}),
                    ...(reviewBudgetAudit ? {reviewBudget: reviewBudgetAudit} : {}),
                    ...(machineOwnedTail ? {
                        machineOwnedTail,
                        machineOwnedTailNote: 'Appended by this tool. An `update` must resubmit it unchanged: re-fetch the review body and edit only the content above the `---` marker.'
                    } : {})
                });
            } catch (error) {
                logger.error(`Error creating PR review on ${target.fullName} PR #${pr_number}:`, error);
                return graphqlError(error.message, error.code || 'GRAPHQL_API_ERROR');
            }
        }

        // action === 'update'
        if (!review_id) {
            return badRequest("Missing required argument for 'update': 'review_id' (the GraphQL node ID of the existing review).", 'MISSING_ARGUMENTS');
        }

        try {
            const currentData   = await GraphqlService.query(GET_PULL_REQUEST_REVIEW, {reviewId: review_id}).catch(nullIfNotFound);
            const currentReview = currentData?.node;

            if (!currentReview?.id) {
                return notFound(`Pull request review ${review_id} not found or returned no review node.`, 'PR_REVIEW_NOT_FOUND');
            }

            const actualRepo = currentReview.pullRequest?.repository?.nameWithOwner;

            if (target.explicit && (!actualRepo || actualRepo.toLowerCase() !== target.fullName.toLowerCase())) {
                return failEnvelope(
                    'REPOSITORY_TARGET_MISMATCH',
                    'Repository Target Mismatch',
                    actualRepo
                        ? `Pull request review ${review_id} belongs to ${actualRepo}, not selected repository ${target.fullName}; no update was sent.`
                        : `Pull request review ${review_id} carried no repository identity, so selected repository ${target.fullName} could not be verified; no update was sent.`,
                    {actualRepo: actualRepo || null, selectedRepo: target.fullName}
                );
            }

            const currentBody     = currentReview.body || '';
            const currentAudit    = getReviewBudgetAuditSnapshot(currentBody);
            const incomingAudit   = getReviewBudgetAuditSnapshot(body);
            const hasMarkerChange = (a, b) => a !== b || a > 1 || b > 1;
            const markerChanges   = [
                ...(hasMarkerChange(currentAudit.managedCount, incomingAudit.managedCount) ? [BUDGET_MANAGED] : []),
                ...(hasMarkerChange(currentAudit.overrideCount, incomingAudit.overrideCount) ? [BUDGET_OVERRIDE] : []),
                ...(!currentAudit.structureValid || !incomingAudit.structureValid ? ['machine-owned-tail-structure'] : [])
            ];

            const terminalChanged   = classifyDropSupersedeReview(currentBody).intent !== classifyDropSupersedeReview(body).intent;
            const auditFieldChanges = [
                ...(currentAudit.tail === incomingAudit.tail ? [] : ['machine-owned-tail']),
                ...currentAudit.auditFieldsOutsideTail.map(label => `current-outside-tail:${label}`),
                ...incomingAudit.auditFieldsOutsideTail.map(label => `incoming-outside-tail:${label}`)
            ];

            if (markerChanges.length > 0 || terminalChanged || auditFieldChanges.length > 0) {
                return failEnvelope(
                    'PR_REVIEW_BUDGET_AUDIT_IMMUTABLE',
                    'PR Review Budget Audit Validation Failed',
                    buildReviewBudgetAuditRefusal({currentAudit, incomingAudit, markerChanges, auditFieldChanges, terminalChanged}),
                    {
                        // The exact bytes to restore, so the remedy does not require reconstructing them.
                        ...(currentAudit.tail ? {requiredTail: currentAudit.tail} : {}),
                        markerChanges,
                        auditFieldChanges,
                        terminalClassificationChanged: terminalChanged
                    }
                );
            }

            const updateFailure =
                getPrReviewTemplateValidationFailure(body, {reviewState: currentReview.state}) ||
                getDemandPacketFailure({body, reviewState: currentReview.state, subject: `review ${review_id}`}).failure ||
                (ROUND_2_H1.test(body) && getRound2DispositionRelationFailure({
                    body,
                    reviews: (currentReview.pullRequest?.reviews?.nodes || []).filter(review => review?.id !== currentReview.id),
                    state  : SUBMISSION_STATE_OF_REVIEW[currentReview.state] ?? currentReview.state
                })) ||
                await verifyUpdatePrReviewDebt({
                    actualRepo,
                    body,
                    currentReview,
                    query: GraphqlService.query.bind(GraphqlService),
                    target
                });

            if (updateFailure) return updateFailure;

            const updateData = await GraphqlService.query(UPDATE_PULL_REQUEST_REVIEW, {pullRequestReviewId: review_id, body});
            const review     = updateData?.updatePullRequestReview?.pullRequestReview;

            if (!review) {
                return graphqlError('updatePullRequestReview returned no pullRequestReview node.');
            }

            return buildReviewMutationResult(`Successfully updated review ${review.id}`, review);
        } catch (error) {
            logger.error(`Error updating PR review ${review_id} for selected repository ${target.fullName}:`, error);
            return graphqlError(error.message);
        }
    }

    /**
     * @summary Re-checks live strict readiness and approver-merge eligibility for a standing
     * approval on an exact unchanged head commit, and executes a commit-pinned squash merge.
     *
     * Performs zero review writes and releases zero `[MERGE_HOLD]` stops: it runs a single fresh
     * live readiness observation (`mode: 'recheck'`) against the current base, governed paths,
     * checks, stops, and mergeability under the unchanged `head_sha`.
     *
     * @param {Object} options
     * @param {Number} options.pr_number Pull request number.
     * @param {String} options.head_sha  Exact 40-character hex commit SHA previously approved by the authenticated seat.
     * @param {String} [options.repo]    Optional bare name or `owner/name` repository target.
     * @param {Object} [dependencies]    Internal bound forge, family-source, and test seams.
     * @returns {Promise<Object>} Structured receipt `{message, prNumber, head, ...receipt}` or bad-request envelope.
     */
    async mergeApprovedPullRequest({pr_number, head_sha, repo} = {}, dependencies = {}) {
        const target = resolveTarget(repo);
        if (target.error) return target;

        if (!Number.isInteger(pr_number) || pr_number < 1) {
            return badRequest("Missing or invalid required argument: 'pr_number' must be a positive integer.");
        }

        if (typeof head_sha !== 'string' || !/^[0-9a-f]{40}$/i.test(head_sha)) {
            return badRequest("Missing or invalid required argument: 'head_sha' must be a 40-character hexadecimal commit SHA.", 'INVALID_HEAD_SHA');
        }

        const verifiedCommitOid = head_sha.toLowerCase(),
              requireIdentity   = typeof dependencies.assertViewer === 'function' || dependencies.identityAssertion !== undefined;

        const receipt = await executeApproverMerge({
            mode       : 'recheck',
            owner      : target.owner,
            repo       : target.repo,
            prNumber   : pr_number,
            verifiedCommitOid,
            acquireRest: () => acquireReviewOperation(dependencies),
            prepare    : async operation => {
                const viewerData = await operation.query(GET_AUTHENTICATED_VIEWER, {}),
                      viewer     = normalizeFamilyActor(viewerData?.viewer);

                if (!isBoundUserViewer(viewer)) {
                    throw createCodedError('GITHUB_VIEWER_UNBOUND', 'The captured acquisition did not return an immutable User viewer.');
                }

                const identityAssertion = typeof dependencies.assertViewer === 'function'
                    ? await dependencies.assertViewer(viewer)
                    : dependencies.identityAssertion ?? null;

                let branchContext = null;

                try {
                    branchContext = parsePullRequestBranchContext(
                        await operation.rest('GET', `/repos/${target.fullName}/pulls/${pr_number}`)
                    );
                } catch (error) {
                    logger.warn(`Branch metadata read failed during re-check on ${target.fullName} PR #${pr_number}: ${error.message}`);
                }

                return {
                    viewer,
                    branchContext,
                    rest         : operation.rest,
                    readReadiness: () => buildMergeReadinessProjection({
                        prNumber        : pr_number,
                        identityAssertion,
                        owner           : target.owner,
                        repo            : target.repo,
                        query           : operation.query,
                        rest            : operation.rest,
                        source          : operation.source,
                        readFamilySource: dependencies.readFamilySource,
                        requireIdentity,
                        ...(dependencies.now ? {now: dependencies.now} : {})
                    })
                };
            },
            ...(dependencies.isEnabled ? {isEnabled: dependencies.isEnabled} : {}),
            ...(dependencies.readRemoteSwitch ? {readRemoteSwitch: dependencies.readRemoteSwitch} : {})
        });

        return {
            message : receipt.summary,
            prNumber: pr_number,
            ...receipt
        };
    }

    /**
     * @summary Unified add/remove of GitHub PR reviewer-requests via the REST `requested_reviewers` endpoint.
     *
     * Verifies the **effect**: the endpoint's own success body carries the resulting `requested_reviewers` /
     * `requested_teams`, and the verdict is read from there. Measured against the live API, GitHub accepts
     * a login that does not exist, answers 200, and seats nobody — so neither the exit code nor the absence
     * of an exception proves a reviewer was assigned. Mirrors `IssueService.assignIssue`'s `verifiedAssignees`
     * post-verify.
     *
     * Sibling to `IssueService.manageIssueAssignees` for PR reviewer invitations — closes the
     * **invitation layer** of the cross-family review mandate (`pull-request §6.1`). The mandate
     * itself is the validation layer (Approved-status before merge); this tool is the active
     * invitation primitive that pairs with it. Without invitation, reviewers learn about PRs
     * needing review via passive notification polling — the latency this tool closes.
     *
     * Calls GitHub's `requested_reviewers` REST endpoint directly (`POST` to add / `DELETE` to remove,
     * on `/repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers`) — it needs only the `repo`
     * scope. The prior `gh pr edit --add/remove-reviewer` path resolved logins via GraphQL, which
     * requires `read:org` (a scope agent tokens routinely lack), so it failed for every agent on that
     * credential class. Permission errors still surface via the `gh` exit code.
     *
     * `add` first reads the live pull request and admits the mutation only after GitHub reports
     * `mergeable: true`. A confirmed conflict returns `PR_MERGE_CONFLICT`; a structurally unusable
     * response or `mergeable: null` after the bounded poll returns `PR_MERGEABILITY_UNAVAILABLE`.
     * `remove` deliberately bypasses this gate so a stale request can always be withdrawn. This is a
     * review-attention gate, not merge readiness: `BLOCKED`, `BEHIND`, and `UNSTABLE` remain admissible
     * when the source-owned boolean is positive.
     *
     * @param {object}    options
     * @param {number}    options.pr_number          The number of the pull request.
     * @param {string[]}  [options.reviewers]        Array of GitHub user logins to add or remove as reviewers.
     * @param {string[]}  [options.team_reviewers]   Array of bare team slugs (no owner prefix — the REST endpoint takes slugs directly).
     * @param {string}    options.action             Either `'add'` or `'remove'`.
     * @param {String}    [options.repo]             Optional bare name or owner/name repository target.
     * @param {Object}    [dependencies]             Test seams for source reads and bounded polling.
     * @param {Function}  [dependencies.execFn]      Shell execution seam.
     * @param {Function}  [dependencies.waitFn]      Retry-delay seam.
     * @param {Number}    [dependencies.mergeabilityAttempts] Maximum mergeability reads.
     * @returns {Promise<object>} On success, a message plus `verifiedReviewers` / `verifiedTeamReviewers`
     * read out of GitHub's response — never echoed from the arguments. A requested login that GitHub did
     * not seat returns `REVIEWER_NOT_SEATED`, a `remove` whose target is still listed returns
     * `REVIEWER_STILL_REQUESTED` (both naming the targets under `unseated`), and a response that cannot be
     * verified returns `REVIEWER_STATE_UNVERIFIABLE`. All three are failures, not partial successes.
     *
     * @see pull-request-workflow.md §6.1 (cross-family mandate — invitation layer cross-reference)
     */
    async managePrReviewers(
        {pr_number, reviewers, team_reviewers, action, repo},
        {
            execFn               = execAsync,
            waitFn               = waitForReviewAdmissionMergeability,
            mergeabilityAttempts = REVIEW_ADMISSION_MERGEABILITY_ATTEMPTS
        } = {}
    ) {
        const target = resolveTarget(repo);

        if (target.error) return target;

        if (!['add', 'remove'].includes(action)) {
            return badRequest("Invalid action. Must be 'add' or 'remove'.");
        }

        // Logins/slugs may arrive with a leading `@`; the REST body wants bare values.
        const stripAt      = list => (list || []).map(v => v.replace(/^@/, ''));
        const reviewerList = stripAt(reviewers),
              teamReviewerList = stripAt(team_reviewers);

        if (reviewerList.length === 0 && teamReviewerList.length === 0) {
            return badRequest("At least one entry in 'reviewers' or 'team_reviewers' is required.", 'MISSING_ARGUMENTS');
        }

        try {
            if (action === 'add') {
                const admission = await admitMergeablePullRequest({
                    mode           : 'reviewers',
                    pr_number,
                    target,
                    readRaw        : async () => (await execFn(`gh api repos/${target.fullName}/pulls/${pr_number}`, {cwd: aiConfig.projectRoot}) || {}).stdout,
                    waitFn,
                    attempts       : mergeabilityAttempts,
                    conflictCode   : 'PR_MERGE_CONFLICT',
                    unavailableCode: 'PR_MERGEABILITY_UNAVAILABLE'
                });
                if (admission.failure) return admission.failure;
            }

            // Use the REST `requested_reviewers` endpoint rather than `gh pr edit --add/remove-reviewer`:
            // the CLI resolves logins via GraphQL, which requires the `read:org` scope that agent tokens
            // routinely lack (they carry `repo`/`project`/`user`/etc. but not `read:org`), so the CLI path
            // fails for every agent on that credential class. REST needs only `repo`. Request body:
            // `reviewers[]` (user logins) + `team_reviewers[]` (bare team slugs — REST takes the slug, not
            // the `owner/slug` form `gh pr edit` requires).
            const method     = action === 'add' ? 'POST' : 'DELETE';
            const allFlags   = [...reviewerList.map(r => `-f 'reviewers[]=${r}'`), ...teamReviewerList.map(t => `-f 'team_reviewers[]=${t}'`)].join(' ');
            const allTargets = [...reviewerList, ...teamReviewerList];
            const command    = `gh api repos/${target.owner}/${target.repo}/pulls/${pr_number}/requested_reviewers -X ${method} ${allFlags}`;
            logger.info(`Attempting to ${action} reviewers on ${target.fullName} PR #${pr_number} via REST: ${allTargets.join(', ')}`);

            const {stdout} = await execFn(command, {cwd: aiConfig.projectRoot}) || {};

            // Report the EFFECT, not the request. Measured directly against the live API: an unknown login
            // is accepted and silently dropped, and that call answered 200 with the full PR object having
            // seated nobody — so `gh` exits 0 and there is no error for the catch below to see. (200 there
            // is the observed unknown-login receipt, not the endpoint's general contract; GitHub documents
            // add as 201 and remove as 200. The verdict does not read the status either way.) Echoing
            // `reviewerList` back as success told callers a reviewer was assigned when none was, and the PR
            // then sat unreviewed with no failure signal anywhere. The success body already carries the
            // resulting state, so the verdict comes from what GitHub returned — never from what we asked for.
            const seated = parseSeatedReviewerState(stdout);

            if (!seated) {
                logger.error(`Unverifiable requested_reviewers response on ${target.fullName} PR #${pr_number}`);
                return failEnvelope('REVIEWER_STATE_UNVERIFIABLE', 'Reviewer state unverifiable',
                    `Cannot confirm reviewer state on PR #${pr_number}: the requested_reviewers response did not carry the expected 'requested_reviewers'/'requested_teams' arrays, so whether ${allTargets.join(', ')} ${action === 'add' ? 'was seated' : 'was removed'} is unknown. Re-read the PR before trusting any reviewer assumption.`,
                    {pr_number});
            }

            // `add` demands presence, `remove` demands absence — the same read-back, inverted.
            const wanted   = action === 'add';
            const unseated = [
                ...reviewerList    .filter(login => seated.users.has(login.toLowerCase()) !== wanted),
                ...teamReviewerList.filter(slug  => seated.teams.has(slug .toLowerCase()) !== wanted)
            ];
            // Derived from GitHub's response, not from the caller's arguments — that is the whole point.
            const verified = {verifiedReviewers: [...seated.users], verifiedTeamReviewers: [...seated.teams]};

            if (unseated.length > 0) {
                // The two actions fail into OPPOSITE observed states, so they cannot share one envelope.
                // A failed `remove` means the target is STILL a requested reviewer — telling that caller
                // "reviewer not seated" and pointing them at the roster describes the inverse of what
                // GitHub just returned, and sends them to look for a nonexistent login when the login
                // demonstrably exists and holds the seat. Each action names its own postcondition.
                const code    = wanted ? 'REVIEWER_NOT_SEATED' : 'REVIEWER_STILL_REQUESTED';
                const error   = wanted ? 'Reviewer not seated' : 'Reviewer still requested';
                const message = wanted
                    ? `${unseated.join(', ')} were not seated as reviewers on PR #${pr_number}. GitHub returned a successful mutation response, but the returned reviewer state does not include them — the usual cause is a login that does not exist or is not a collaborator. Verify the login against the roster in ai/graph/identityRoots.mjs.`
                    : `${unseated.join(', ')} remain requested reviewers on PR #${pr_number}: the removal was not applied. GitHub returned a successful mutation response, but the returned reviewer state still lists them, so the seat is NOT free. Re-read the PR's reviewer state before assigning it to anyone else.`;

                logger.error(`${code} on ${target.fullName} PR #${pr_number}: ${unseated.join(', ')}`);

                return failEnvelope(code, error, message, {
                    pr_number,
                    // Targets whose requested change was not applied: absent after `add`, present after
                    // `remove`. The name reads add-shaped; the meaning is action-relative, and `code` is
                    // the field that says which direction failed.
                    unseated,
                    // Same meaning as on the success path: who GitHub reports as seated right now.
                    ...verified
                });
            }

            return {
                message: `Successfully ${action === 'add' ? 'requested' : 'removed'} reviewers on PR #${pr_number}: ${allTargets.join(', ')} (verified against the returned reviewer state)`,
                pr_number,
                ...verified
            };
        } catch (error) {
            logger.error(`Error managing reviewers on ${target.fullName} PR #${pr_number}:`, error);
            return failEnvelope('GH_API_ERROR', 'GitHub API request failed',
                `Failed to ${action} reviewers on PR #${pr_number}: ${error.message} (the reviewer-admission and requested_reviewers REST reads need only the repo scope)`,
                {details: error.stderr || error.message});
        }
    }
}

const PullRequestServiceSingleton = Neo.setupClass(PullRequestService);

// Named for the spec: the relation is a pure function of (body, prior reviews, state), so it is
// worth driving directly rather than only through a stubbed GraphQL round-trip.
export {buildCheckoutPullRequest, getRound2DispositionRelationFailure};
export default PullRequestServiceSingleton;
