/**
 * @module ai/services/github-workflow/shared/prReviewArchitectureDebt
 * @summary Scans and verifies explicitly routed architecture-debt citations in managed PR reviews
 * using the shared `neo-agent-skills/pr-review-policy` grammar and one bounded GraphQL read.
 */
import {
    architectureDebtRoutes,
    REMEDIES,
    unfencedLines
} from 'neo-agent-skills/pr-review-policy';
import logger                             from '../../../mcp/server/github-workflow/logger.mjs';
import {buildArchitectureDebtRoutesQuery} from '../queries/mutations.mjs';

const MANAGED_REVIEWER_SENTINEL = 'neo-managed-review';

/**
 * @summary Scans a review body for architecture-debt route declarations via `architectureDebtRoutes`.
 * @param {Object} options
 * @param {String} options.body             Candidate review body.
 * @param {String} options.repository       Target `owner/repo` string.
 * @param {String} [options.state=APPROVED] GitHub review state (`APPROVED` | `CHANGES_REQUESTED` | `COMMENTED` | `DISMISSED`).
 * @returns {{failure: Object|null, numbers: Number[]}}
 */
export function scanArchitectureDebtRoutes({body, repository, state = 'APPROVED'}) {
    const numbers = architectureDebtRoutes({
        repository,
        review: {
            body    : String(body || ''),
            reviewer: MANAGED_REVIEWER_SENTINEL,
            state
        }
    });

    if (numbers === null) {
        return {
            failure: {
                error  : 'Architecture Debt Route Validation Failed',
                message: REMEDIES.ARCHITECTURE_DEBT_UNROUTED,
                code   : 'ARCHITECTURE_DEBT_UNROUTED'
            },
            numbers: []
        };
    }

    return {failure: null, numbers};
}

/**
 * @summary Extracts explicit `owner/repo` prefixes after `escalated:` on unfenced lines so an `update`
 * without an explicit `repo` argument defers only when a single candidate repository qualifier exists.
 * @param {String} body Candidate review body.
 * @returns {String[]}
 */
export function collectEscalatedRepositories(body) {
    const repos = new Set();

    for (const line of unfencedLines(body)) {
        for (const match of line.matchAll(/\bescalated:\s*([\w.-]+\/[\w.-]+)#\d+/gi)) {
            repos.add(match[1]);
        }
    }

    return [...repos];
}

/**
 * @summary Verifies explicitly routed architecture-debt issue numbers in one bounded GraphQL read
 * against live issue states and the pull request's closing issue references.
 * @param {Object}   options
 * @param {Number[]} options.numbers    Validated issue numbers from `architectureDebtRoutes`.
 * @param {String}   options.owner      Target repository owner.
 * @param {Number}   options.prNumber   Pull request number.
 * @param {Function} options.query      GraphQL query runner.
 * @param {String}   options.repo       Target repository name.
 * @param {String}   options.repository Target `owner/repo` string.
 * @returns {Promise<Object|null>} Structured `ARCHITECTURE_DEBT_UNROUTED` / `ARCHITECTURE_DEBT_UNVERIFIED`
 *                                 refusal, or `null` when every route is verified.
 */
export async function verifyArchitectureDebtRoutes({numbers, owner, prNumber, query, repo, repository}) {
    if (!Array.isArray(numbers) || numbers.length === 0) {
        return null;
    }

    const unrouted = {
        error  : 'Architecture Debt Route Validation Failed',
        message: REMEDIES.ARCHITECTURE_DEBT_UNROUTED,
        code   : 'ARCHITECTURE_DEBT_UNROUTED'
    };
    const unverified = {
        error  : 'Architecture Debt Route Verification Failed',
        message: REMEDIES.ARCHITECTURE_DEBT_UNVERIFIED,
        code   : 'ARCHITECTURE_DEBT_UNVERIFIED'
    };

    let resolved;

    try {
        resolved = await query(
            buildArchitectureDebtRoutesQuery(numbers),
            {owner, prNumber, repo},
            {strict: false}
        );
    } catch (error) {
        logger.warn(`Architecture debt route lookup failed for ${repository} PR #${prNumber}: ${error.message}`);
        return unverified;
    }

    const errors = Array.isArray(resolved?.errors) ? resolved.errors : [];

    if (errors.some(err =>
        err?.type !== 'NOT_FOUND' ||
        !Array.isArray(err?.path) ||
        err.path.length !== 2 ||
        err.path[0] !== 'repository' ||
        !/^t\d+$/.test(String(err.path[1]))
    )) {
        return unverified;
    }

    const observed     = resolved?.data?.repository ?? resolved?.repository ?? null;
    const closing      = observed?.pullRequest?.closingIssuesReferences;
    const expectedRepo = repository.toLowerCase();

    if (
        typeof observed?.nameWithOwner !== 'string' ||
        observed.nameWithOwner.toLowerCase() !== expectedRepo ||
        observed.pullRequest?.number !== prNumber ||
        closing?.pageInfo?.hasNextPage !== false ||
        !Array.isArray(closing.nodes) ||
        closing.nodes.some(row => typeof row?.repository?.nameWithOwner !== 'string' || !Number.isInteger(row.number))
    ) {
        return unverified;
    }

    for (const number of numbers) {
        const targetNode = observed[`t${number}`];

        if (
            targetNode?.__typename === 'PullRequest' ||
            targetNode?.state === 'CLOSED' ||
            closing.nodes.some(row => row.number === number && row.repository.nameWithOwner.toLowerCase() === expectedRepo)
        ) {
            return unrouted;
        }

        if (
            targetNode?.__typename !== 'Issue' ||
            targetNode.number !== number ||
            targetNode.state !== 'OPEN'
        ) {
            return unverified;
        }
    }

    return null;
}

/**
 * @summary Runs pre-fetch architecture-debt syntax validation for `manage_pr_review`, deferring only
 * a single repository-qualified `update` when no explicit `repo` argument was supplied.
 * @param {Object} options
 * @param {String} options.action      `'create'` or `'update'`.
 * @param {String} options.body        Candidate review body.
 * @param {String} [options.reviewState] Mapped GitHub review state.
 * @param {Object} options.target      Resolved repository target `{explicit, fullName}`.
 * @returns {{failure: Object|null, numbers: Number[]}}
 */
export function preflightManagePrReviewDebt({action, body, reviewState, target}) {
    const scan = scanArchitectureDebtRoutes({
        body,
        repository: target.fullName,
        state     : reviewState ?? 'APPROVED'
    });

    if (!scan.failure || action !== 'update' || target.explicit) {
        return scan;
    }

    const candidates = collectEscalatedRepositories(body);

    if (candidates.length === 1 && scanArchitectureDebtRoutes({body, repository: candidates[0]}).failure === null) {
        return {failure: null, numbers: []};
    }

    return scan;
}

/**
 * @summary Validates architecture-debt syntax and live targets on a submitted review update against
 * the existing review's actual repository, pull request number, and state.
 * @param {Object}   options
 * @param {String}   [options.actualRepo]  `nameWithOwner` from `GET_PULL_REQUEST_REVIEW`.
 * @param {String}   options.body          Candidate review body.
 * @param {Object}   options.currentReview Existing `PullRequestReview` node.
 * @param {Function} options.query         GraphQL query runner.
 * @param {Object}   options.target        Resolved repository target `{fullName}`.
 * @returns {Promise<Object|null>} Structured refusal or `null` when verified.
 */
export async function verifyUpdatePrReviewDebt({actualRepo, body, currentReview, query, target}) {
    if (!actualRepo && collectEscalatedRepositories(body).length > 0) {
        return {
            error  : 'Architecture Debt Route Verification Failed',
            message: REMEDIES.ARCHITECTURE_DEBT_UNVERIFIED,
            code   : 'ARCHITECTURE_DEBT_UNVERIFIED'
        };
    }

    const scan = scanArchitectureDebtRoutes({
        body,
        repository: actualRepo || target.fullName,
        state     : currentReview.state
    });

    if (scan.failure) {
        return scan.failure;
    }

    if (scan.numbers.length === 0) {
        return null;
    }

    const actualPrNumber = currentReview.pullRequest?.number;
    const repoParts      = typeof actualRepo === 'string' ? actualRepo.split('/') : [];

    if (!Number.isInteger(actualPrNumber) || repoParts.length !== 2 || !repoParts[0] || !repoParts[1]) {
        return {
            error  : 'Architecture Debt Route Verification Failed',
            message: REMEDIES.ARCHITECTURE_DEBT_UNVERIFIED,
            code   : 'ARCHITECTURE_DEBT_UNVERIFIED'
        };
    }

    return verifyArchitectureDebtRoutes({
        numbers   : scan.numbers,
        owner     : repoParts[0],
        prNumber  : actualPrNumber,
        query,
        repo      : repoParts[1],
        repository: actualRepo
    });
}

