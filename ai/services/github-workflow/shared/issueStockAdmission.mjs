/**
 * Pre-Flight (structural fast-path): `issueStockAdmission.mjs` matches the pure, no-I/O policy
 * helpers in this directory (`discussionRoutingDisposition.mjs`, `repositoryTarget.mjs`). It owns
 * the queue-stock admission policy, named critical exception validation, typed refusal/receipt
 * projection, and per-repository in-process admission serializer for GitHub issue creation.
 *
 * @module ai/services/github-workflow/shared/issueStockAdmission
 * @summary Enforces projected per-repository open issue and open pull request ceilings at the
 * shared MCP issue-creation boundary, failing closed on missing or invalid stock telemetry and
 * admitting only explicit named critical exceptions with factual evidence and an accountable owner.
 */

export const MAX_OPEN_ISSUES = 50;
export const MAX_OPEN_PRS    = 25;

export const ISSUE_STOCK_ADMISSION_SCHEMA_VERSION = 'issue-stock-admission.v1';

export const ADMISSION_EXCEPTION_CATEGORIES = Object.freeze([
    'urgent-release-blocker',
    'capacity-repair',
    'outside-defect-report',
    'existing-correction'
]);

export const ENFORCEMENT_BOUNDARY = 'shared-mcp-create-issue-only';

const repoAdmissionChains = new Map();

/**
 * @summary Returns true only for non-null plain objects (rejecting primitives, arrays, and built-ins).
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false
    }

    const proto = Object.getPrototypeOf(value);

    return proto === Object.prototype || proto === null
}

/**
 * @summary Returns true for non-negative finite integers accepted as live GitHub stock counts.
 * @param {*} value Candidate count.
 * @returns {Boolean}
 */
function isNonNegativeInteger(value) {
    return Number.isInteger(value) && value >= 0
}

/**
 * @summary Normalizes an optional stock error into a readable string diagnostic.
 * @param {*} stockError Raw error or string.
 * @returns {String}
 */
function formatStockError(stockError) {
    if (stockError instanceof Error) {
        return stockError.message || stockError.name || 'stock-query-failed'
    }

    const detail = stockError == null ? '' : String(stockError).trim();

    return detail || 'incomplete-stock-response'
}

/**
 * @summary Builds the static threshold record attached to every admission payload.
 * @returns {{maxOpenIssues: Number, maxOpenPullRequests: Number}}
 */
function buildThresholds() {
    return {
        maxOpenIssues      : MAX_OPEN_ISSUES,
        maxOpenPullRequests: MAX_OPEN_PRS
    }
}

/**
 * @summary Validates an optional structured critical admission exception.
 *
 * Blanket bypasses (booleans, strings, arrays, empty objects) are rejected. A valid exception
 * must be a plain object specifying one of the four allowed critical categories, a non-empty
 * factual `reason`, and a non-empty accountable `owner`.
 *
 * @param {*} admissionException Optional caller-supplied exception payload.
 * @returns {{present: Boolean, valid: Boolean, normalized?: Object|null, code?: String, message?: String}}
 */
export function validateAdmissionException(admissionException) {
    if (admissionException === undefined || admissionException === null) {
        return {
            present   : false,
            valid     : true,
            normalized: null
        }
    }

    const allowedList = ADMISSION_EXCEPTION_CATEGORIES.join(', ');

    if (!isPlainObject(admissionException)) {
        return {
            present: true,
            valid  : false,
            code   : 'INVALID_ADMISSION_EXCEPTION',
            message: `Invalid admissionException: expected a plain object {category, reason, owner} with category in [${allowedList}]; blanket or non-object bypasses are refused.`
        }
    }

    const {category, reason, owner} = admissionException;

    if (typeof category !== 'string' || !ADMISSION_EXCEPTION_CATEGORIES.includes(category)) {
        return {
            present: true,
            valid  : false,
            code   : 'INVALID_ADMISSION_EXCEPTION',
            message: `Invalid admissionException.category ${JSON.stringify(category)}: expected one of [${allowedList}].`
        }
    }

    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';

    if (!trimmedReason) {
        return {
            present: true,
            valid  : false,
            code   : 'INVALID_ADMISSION_EXCEPTION',
            message: 'Invalid admissionException.reason: expected a non-empty factual justification string.'
        }
    }

    const trimmedOwner = typeof owner === 'string' ? owner.trim() : '';

    if (!trimmedOwner) {
        return {
            present: true,
            valid  : false,
            code   : 'INVALID_ADMISSION_EXCEPTION',
            message: 'Invalid admissionException.owner: expected a non-empty accountable owner handle or login.'
        }
    }

    return {
        present   : true,
        valid     : true,
        normalized: {
            category,
            reason: trimmedReason,
            owner : trimmedOwner
        }
    }
}

/**
 * @summary Evaluates projected queue-stock admission for one shared MCP issue creation request.
 *
 * Separate open issue and open pull request counts (PRs including drafts) are checked against
 * projected ceilings: creating an issue at 50 open issues projects to 51 (>50) and defers; 49 open
 * issues with <=25 open PRs is eligible; >25 open PRs defers regardless of open issues. Unknown,
 * incomplete, or errored stock telemetry fails closed unless a valid named exception is supplied.
 *
 * @param {Object}  [options]
 * @param {Number}  [options.openIssues]         Live open issue count (excluding pull requests).
 * @param {Number}  [options.openPullRequests]   Live open pull request count (including drafts).
 * @param {*}       [options.stockError]         Optional telemetry error from the stock query.
 * @param {*}       [options.admissionException] Optional structured critical exception.
 * @param {String}  [options.repo]               Target `owner/name` repository coordinate.
 * @param {String}  [options.observedAt]         Optional ISO-8601 observation timestamp.
 * @returns {Object} Typed admission verdict (`admitted: true` with `admission`, or `admitted: false`
 *     with `error`, `code`, `message`, and `admission`).
 */
export function evaluateIssueStockAdmission({
    openIssues,
    openPullRequests,
    stockError,
    admissionException,
    repo,
    observedAt
} = {}) {
    const
        exceptionCheck = validateAdmissionException(admissionException),
        repoName       = typeof repo === 'string' && repo.trim() ? repo.trim() : null,
        timestamp      = typeof observedAt === 'string' && observedAt.trim() ? observedAt : new Date().toISOString(),
        thresholds     = buildThresholds(),
        hasValidStock  = !stockError && isNonNegativeInteger(openIssues) && isNonNegativeInteger(openPullRequests);

    if (!exceptionCheck.valid) {
        const stock = hasValidStock ? {
            openIssues,
            openPullRequests,
            projectedOpenIssues: openIssues + 1,
            state              : openIssues + 1 > MAX_OPEN_ISSUES || openPullRequests > MAX_OPEN_PRS ? 'red' : 'green'
        } : {
            openIssues         : isNonNegativeInteger(openIssues) ? openIssues : null,
            openPullRequests   : isNonNegativeInteger(openPullRequests) ? openPullRequests : null,
            projectedOpenIssues: isNonNegativeInteger(openIssues) ? openIssues + 1 : null,
            state              : 'unknown',
            ...(stockError ? {error: formatStockError(stockError)} : {})
        };

        return {
            admitted : false,
            error    : 'Invalid Admission Exception',
            code     : exceptionCheck.code,
            message  : exceptionCheck.message,
            admission: {
                schemaVersion      : ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status             : 'rejected-invalid-exception',
                reasonCode         : 'invalid-admission-exception',
                repo               : repoName,
                observedAt         : timestamp,
                thresholds,
                stock,
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            }
        }
    }

    if (!hasValidStock) {
        const
            errorDetail = formatStockError(stockError),
            stock       = {
                openIssues         : null,
                openPullRequests   : null,
                projectedOpenIssues: null,
                state              : 'unknown',
                error              : errorDetail
            };

        if (exceptionCheck.present) {
            return {
                admitted : true,
                admission: {
                    schemaVersion      : ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                    status             : 'admitted-exception',
                    reasonCode         : 'named-exception',
                    repo               : repoName,
                    observedAt         : timestamp,
                    thresholds,
                    stock,
                    exception          : exceptionCheck.normalized,
                    enforcementBoundary: ENFORCEMENT_BOUNDARY
                }
            }
        }

        const repoLabel = repoName || 'the target repository';

        return {
            admitted: false,
            error   : 'Queue Stock Telemetry Unavailable',
            code    : 'QUEUE_STOCK_UNKNOWN',
            message : [
                `Discretionary issue creation in ${repoLabel} is held because live separate open issue and open pull request counts could not be verified (${errorDetail}).`,
                `Unknown or incomplete stock telemetry fails closed and never establishes green admission (ceilings: <=${MAX_OPEN_ISSUES} projected open issues, <=${MAX_OPEN_PRS} open PRs).`,
                `Retry once telemetry recovers, or pass a structured admissionException ({category, reason, owner}) for an urgent critical item.`,
                `Enforcement boundary: ${ENFORCEMENT_BOUNDARY} (direct gh CLI and browser UI writes are not enforced by this MCP gate).`
            ].join(' '),
            admission: {
                schemaVersion      : ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status             : 'held-unknown',
                reasonCode         : 'stock-telemetry-unavailable',
                repo               : repoName,
                observedAt         : timestamp,
                thresholds,
                stock,
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            }
        }
    }

    const
        projectedOpenIssues = openIssues + 1,
        issuesOverLimit     = projectedOpenIssues > MAX_OPEN_ISSUES,
        prsOverLimit        = openPullRequests > MAX_OPEN_PRS;

    if (!issuesOverLimit && !prsOverLimit) {
        return {
            admitted : true,
            admission: {
                schemaVersion: ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status       : 'admitted',
                reasonCode   : 'stock-within-limits',
                repo         : repoName,
                observedAt   : timestamp,
                thresholds,
                stock        : {
                    openIssues,
                    openPullRequests,
                    projectedOpenIssues,
                    state: 'green'
                },
                ...(exceptionCheck.present ? {exception: exceptionCheck.normalized} : {}),
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            }
        }
    }

    let reasonCode;

    if (issuesOverLimit && prsOverLimit) {
        reasonCode = 'issues-and-prs-ceiling-exceeded'
    } else if (issuesOverLimit) {
        reasonCode = openIssues > MAX_OPEN_ISSUES
            ? 'issues-ceiling-exceeded'
            : 'projected-issues-ceiling-exceeded'
    } else {
        reasonCode = 'prs-ceiling-exceeded'
    }

    const stock = {
        openIssues,
        openPullRequests,
        projectedOpenIssues,
        state: 'red'
    };

    if (exceptionCheck.present) {
        return {
            admitted : true,
            admission: {
                schemaVersion      : ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status             : 'admitted-exception',
                reasonCode         : 'named-exception',
                blockedBy          : reasonCode,
                repo               : repoName,
                observedAt         : timestamp,
                thresholds,
                stock,
                exception          : exceptionCheck.normalized,
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            }
        }
    }

    const repoLabel = repoName || 'the target repository';

    return {
        admitted: false,
        error   : 'Queue Stock Admission Deferred',
        code    : 'QUEUE_PRESSURE_DEFERRED',
        message : [
            `Discretionary issue creation in ${repoLabel} is deferred due to queue pressure (${reasonCode}):`,
            `observed ${openIssues} open issues (projected ${projectedOpenIssues} vs ceiling ${MAX_OPEN_ISSUES})`,
            `and ${openPullRequests} open pull requests including drafts (ceiling ${MAX_OPEN_PRS}).`,
            `Drain existing open issues or pull requests before filing discretionary issues, or pass a structured admissionException ({category, reason, owner}) for an urgent critical item.`,
            `Enforcement boundary: ${ENFORCEMENT_BOUNDARY} (direct gh CLI and browser UI writes are not enforced by this MCP gate).`
        ].join(' '),
        admission: {
            schemaVersion      : ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
            status             : 'deferred',
            reasonCode,
            repo               : repoName,
            observedAt         : timestamp,
            thresholds,
            stock,
            enforcementBoundary: ENFORCEMENT_BOUNDARY
        }
    }
}

/**
 * @summary Serializes per-repository issue admission and creation steps in FIFO order in-process.
 *
 * Eliminates in-process TOCTOU overshoot at stock boundaries (such as concurrent callers at 49
 * open issues) while allowing distinct repositories to proceed independently. Always releases the
 * slot and deletes idle map entries in `finally` on completion, refusal, or thrown error.
 *
 * @param {String}   repoKey Repository coordinate (normalized case-insensitively).
 * @param {Function} taskFn  Async callback executing fresh stock read, evaluation, and creation.
 * @returns {Promise<*>} Result of `taskFn()`.
 */
export async function withRepoIssueAdmissionLock(repoKey, taskFn) {
    const
        normalizedKey = String(repoKey || '').trim().toLowerCase() || '__default__',
        previous      = repoAdmissionChains.get(normalizedKey) || Promise.resolve();

    let release;

    const
        current = new Promise(resolve => {
            release = resolve
        }),
        tail    = previous.then(() => current);

    repoAdmissionChains.set(normalizedKey, tail);

    try {
        await previous;
        return await taskFn()
    } finally {
        release();
        if (repoAdmissionChains.get(normalizedKey) === tail) {
            repoAdmissionChains.delete(normalizedKey)
        }
    }
}

/**
 * @summary Clears the in-process repository admission lock map for clean test isolation.
 */
export function resetRepoIssueAdmissionLocks() {
    repoAdmissionChains.clear()
}

/**
 * @summary Reads fresh separate open-issue and open-PR counts through the injected query seam and
 * evaluates queue-stock admission, failing closed on query errors or incomplete responses.
 *
 * @param {Object}   options
 * @param {Function} options.queryRepoStock       Async reader returning `{repository: {issues: {totalCount}, pullRequests: {totalCount}}}`.
 * @param {String}   options.repo                 Target `owner/name` repository coordinate.
 * @param {*}        [options.admissionException] Optional structured critical exception.
 * @param {String}   [options.observedAt]         Optional ISO-8601 observation timestamp.
 * @returns {Promise<Object>} Evaluation result from {@link evaluateIssueStockAdmission}.
 */
export async function checkRepoIssueStockAdmission({queryRepoStock, repo, admissionException, observedAt}) {
    let openIssues, openPullRequests, stockError;

    try {
        const
            data       = await queryRepoStock(),
            repository = data?.repository;

        if (!repository) {
            stockError = 'repository-missing-from-stock-response'
        } else {
            openIssues       = repository.issues?.totalCount;
            openPullRequests = repository.pullRequests?.totalCount
        }
    } catch (error) {
        stockError = error?.message || String(error)
    }

    return evaluateIssueStockAdmission({
        openIssues,
        openPullRequests,
        stockError,
        admissionException,
        repo,
        observedAt
    })
}

/**
 * @summary Executes the complete single-repository issue admission workflow.
 *
 * Validates `admissionException` before any preflight I/O, runs optional `beforeLock` checks
 * (such as assignee write permissions), serializes `[fresh stock read -> evaluate -> create]`
 * per repository, and invokes `createIssueFn` only when admission succeeds.
 *
 * @param {Object}   options
 * @param {String}   options.repo                 Target `owner/name` repository coordinate.
 * @param {*}        [options.admissionException] Optional structured critical exception.
 * @param {Function} [options.beforeLock]         Optional async preflight returning an error object to abort before locking.
 * @param {Function} options.queryRepoStock       Async reader for live separate open-issue and open-PR counts.
 * @param {Function} options.createIssueFn        Async `(admission) => Promise<Object>` performing issue creation.
 * @param {Function} [options.onRefused]          Optional `(refusal) => void` hook called on admission refusal.
 * @returns {Promise<Object>} Result from `createIssueFn`, `beforeLock`, or a typed admission refusal.
 */
export async function executeAdmittedIssueCreation({
    repo,
    admissionException,
    beforeLock,
    queryRepoStock,
    createIssueFn,
    onRefused
}) {
    const exceptionCheck = validateAdmissionException(admissionException);

    if (!exceptionCheck.valid) {
        const
            rejected = evaluateIssueStockAdmission({admissionException, repo}),
            refusal  = {
                error    : rejected.error,
                message  : rejected.message,
                code     : rejected.code,
                admission: rejected.admission
            };

        onRefused?.(refusal);
        return refusal
    }

    if (beforeLock) {
        const preflightError = await beforeLock();

        if (preflightError) {
            return preflightError
        }
    }

    return withRepoIssueAdmissionLock(repo, async () => {
        const evaluation = await checkRepoIssueStockAdmission({
            queryRepoStock,
            repo,
            admissionException
        });

        if (!evaluation.admitted) {
            const refusal = {
                error    : evaluation.error,
                message  : evaluation.message,
                code     : evaluation.code,
                admission: evaluation.admission
            };

            onRefused?.(refusal);
            return refusal
        }

        return createIssueFn(evaluation.admission)
    })
}
