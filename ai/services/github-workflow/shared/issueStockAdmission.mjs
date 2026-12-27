/**
 * Pure queue-stock admission policy for governed GitHub repositories at the shared MCP
 * issue-creation boundary. Evaluates live open pull request ceilings (plus optional per-repo
 * open issue ceilings when explicitly configured), validates structured critical exceptions,
 * and fails closed on missing or invalid telemetry.
 *
 * @module ai/services/github-workflow/shared/issueStockAdmission
 * @summary Enforces per-repository queue-stock ceilings (open PR ceiling for `neomjs/neo`, with
 * optional open-issue ceilings when explicitly configured) at `IssueService#createIssue`, failing
 * closed on unknown telemetry unless a valid structured critical exception is supplied.
 */

export const GOVERNED_ISSUE_STOCK_CEILINGS = Object.freeze({
    'neomjs/neo': Object.freeze({maxOpenPullRequests: 25})
});

export const ADMISSION_EXCEPTION_CATEGORIES = Object.freeze([
    'urgent-release-blocker',
    'capacity-repair',
    'outside-defect-report',
    'existing-correction'
]);

const DEFAULT_CEILING = GOVERNED_ISSUE_STOCK_CEILINGS['neomjs/neo'];

/**
 * @summary Returns true only for non-null plain objects (rejecting primitives, arrays, and built-ins).
 * @param {*} value Candidate value.
 * @returns {Boolean}
 */
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * @summary Returns true for non-negative finite integers accepted as live GitHub stock counts.
 * @param {*} value Candidate count.
 * @returns {Boolean}
 */
const isNonNegativeInteger = value => Number.isInteger(value) && value >= 0;

/**
 * @summary Normalizes an optional stock error into a readable diagnostic string.
 * @param {*} stockError Raw error or string.
 * @returns {String}
 */
function formatStockError(stockError) {
    if (stockError instanceof Error) return stockError.message || stockError.name || 'stock-query-failed';
    return (stockError == null ? '' : String(stockError).trim()) || 'incomplete-stock-response'
}

/**
 * @summary Builds the canonical admission record shape once for every evaluation outcome.
 * @param {Object}      fields
 * @param {String}      fields.status
 * @param {String}      fields.reasonCode
 * @param {String|null} fields.repo
 * @param {String}      fields.observedAt
 * @param {Object}      fields.stock
 * @param {String}      [fields.blockedBy]
 * @param {Object|null} [fields.exception]
 * @returns {Object}
 */
function buildAdmissionRecord({status, reasonCode, repo, observedAt, stock, blockedBy, exception}) {
    return {
        status,
        reasonCode,
        ...(blockedBy ? {blockedBy} : {}),
        repo,
        observedAt,
        stock,
        ...(exception ? {exception} : {})
    }
}

/**
 * @summary Formats the active numeric ceilings into a concise diagnostic phrase.
 * @param {Object} ceiling Active ceiling object.
 * @returns {String}
 */
function formatActiveCeilings({maxOpenIssues, maxOpenPullRequests}) {
    const parts = [];
    if (isNonNegativeInteger(maxOpenIssues))       parts.push(`<=${maxOpenIssues} projected open issues`);
    if (isNonNegativeInteger(maxOpenPullRequests)) parts.push(`<=${maxOpenPullRequests} open PRs`);
    return parts.join(', ')
}

/**
 * @summary Resolves the configured queue-stock ceiling for a repository, or `null` if ungoverned.
 * @param {String} owner                                    Repository owner login or organization.
 * @param {String} repo                                     Repository name.
 * @param {Object} [ceilings=GOVERNED_ISSUE_STOCK_CEILINGS] Governed repository ceiling map.
 * @returns {{maxOpenIssues?: Number, maxOpenPullRequests?: Number}|null}
 */
export function resolveIssueStockCeiling(owner, repo, ceilings = GOVERNED_ISSUE_STOCK_CEILINGS) {
    const normalizedOwner = typeof owner === 'string' ? owner.trim().toLowerCase() : '',
          normalizedRepo  = typeof repo  === 'string' ? repo.trim().toLowerCase()  : '';

    if (!normalizedOwner || !normalizedRepo || !isPlainObject(ceilings)) return null;

    const key = `${normalizedOwner}/${normalizedRepo}`;
    if (Object.hasOwn(ceilings, key)) return ceilings[key] ?? null;

    for (const [entryKey, ceiling] of Object.entries(ceilings)) {
        if (entryKey.trim().toLowerCase() === key) return ceiling ?? null
    }

    return null
}

/**
 * @summary Validates an optional structured critical admission exception.
 *
 * Blanket bypasses (booleans, strings, arrays, empty objects) are rejected. A valid exception
 * must be a plain object specifying one of the allowed categories, a non-empty factual `reason`,
 * and a non-empty accountable `owner`.
 *
 * @param {*} admissionException Optional caller-supplied exception payload.
 * @returns {{present: Boolean, valid: Boolean, normalized?: Object|null, code?: String, message?: String}}
 */
export function validateAdmissionException(admissionException) {
    if (admissionException == null) return {present: false, valid: true, normalized: null};

    const allowedList = ADMISSION_EXCEPTION_CATEGORIES.join(', ');
    const invalid     = message => ({present: true, valid: false, code: 'INVALID_ADMISSION_EXCEPTION', message});

    if (!isPlainObject(admissionException)) {
        return invalid(`Invalid admissionException: expected a plain object {category, reason, owner} with category in [${allowedList}]; blanket or non-object bypasses are refused.`)
    }

    const {category, reason, owner} = admissionException;
    const trimmedReason             = typeof reason === 'string' ? reason.trim() : '';
    const trimmedOwner              = typeof owner  === 'string' ? owner.trim()  : '';

    if (typeof category !== 'string' || !ADMISSION_EXCEPTION_CATEGORIES.includes(category)) {
        return invalid(`Invalid admissionException.category ${JSON.stringify(category)}: expected one of [${allowedList}].`)
    }
    if (!trimmedReason) return invalid('Invalid admissionException.reason: expected a non-empty factual justification string.');
    if (!trimmedOwner)  return invalid('Invalid admissionException.owner: expected a non-empty accountable owner handle or login.');

    return {present: true, valid: true, normalized: {category, reason: trimmedReason, owner: trimmedOwner}}
}

/**
 * @summary Evaluates projected queue-stock admission for one governed repository issue creation request.
 *
 * Live open pull request counts (including drafts) — and projected open issue counts when
 * `maxOpenIssues` is explicitly configured on `ceiling` — are checked against the active ceiling.
 * Unknown, incomplete, or errored stock telemetry fails closed unless a valid structured exception
 * is supplied.
 *
 * @param {Object}  [options]
 * @param {Number}  [options.openIssues]         Live open issue count (excluding pull requests).
 * @param {Number}  [options.openPullRequests]   Live open pull request count (including drafts).
 * @param {*}       [options.stockError]         Optional telemetry error from the stock query.
 * @param {*}       [options.admissionException] Optional structured critical exception.
 * @param {String}  [options.repo]               Target `owner/name` repository coordinate.
 * @param {Object}  [options.ceiling]            Active `{maxOpenIssues?, maxOpenPullRequests?}` ceiling.
 * @param {String}  [options.observedAt]         Optional ISO-8601 observation timestamp.
 * @returns {Object} Typed admission verdict (`admitted: true` with `admission`, or `admitted: false`
 *     with `error`, `code`, `message`, and `admission`).
 */
export function evaluateIssueStockAdmission({openIssues, openPullRequests, stockError, admissionException, repo, ceiling = DEFAULT_CEILING, observedAt} = {}) {
    const {maxOpenIssues, maxOpenPullRequests} = ceiling;
    const hasIssueCeiling                      = isNonNegativeInteger(maxOpenIssues),
          hasPrCeiling    = isNonNegativeInteger(maxOpenPullRequests),
          exceptionCheck  = validateAdmissionException(admissionException),
          repoName        = typeof repo === 'string' && repo.trim() ? repo.trim() : null,
          repoLabel       = repoName || 'the target repository',
          timestamp       = typeof observedAt === 'string' && observedAt.trim() ? observedAt : new Date().toISOString(),
          hasValidStock   = !stockError && isNonNegativeInteger(openIssues) && isNonNegativeInteger(openPullRequests);

    const admit  = fields => ({admitted: true, admission: buildAdmissionRecord({repo: repoName, observedAt: timestamp, ...fields})});
    const refuse = (error, code, message, fields) => ({admitted: false, error, code, message, admission: buildAdmissionRecord({repo: repoName, observedAt: timestamp, ...fields})});

    if (!exceptionCheck.valid) {
        const stock = hasValidStock
            ? {
                openIssues,
                openPullRequests,
                projectedOpenIssues: openIssues + 1,
                state              : (hasIssueCeiling && openIssues + 1 > maxOpenIssues) || (hasPrCeiling && openPullRequests > maxOpenPullRequests) ? 'red' : 'green'
            }
            : {
                openIssues         : isNonNegativeInteger(openIssues) ? openIssues : null,
                openPullRequests   : isNonNegativeInteger(openPullRequests) ? openPullRequests : null,
                projectedOpenIssues: isNonNegativeInteger(openIssues) ? openIssues + 1 : null,
                state              : 'unknown',
                ...(stockError ? {error: formatStockError(stockError)} : {})
            };

        return refuse('Invalid Admission Exception', exceptionCheck.code, exceptionCheck.message, {
            status: 'rejected-invalid-exception', reasonCode: 'invalid-admission-exception', stock
        })
    }

    if (!hasValidStock) {
        const errorDetail = formatStockError(stockError),
              stock       = {openIssues: null, openPullRequests: null, projectedOpenIssues: null, state: 'unknown', error: errorDetail};

        if (exceptionCheck.present) {
            return admit({status: 'admitted-exception', reasonCode: 'named-exception', stock, exception: exceptionCheck.normalized})
        }

        const message = `Discretionary issue creation in ${repoLabel} is held because live separate open issue and open pull request counts could not be verified (${errorDetail}). Unknown or incomplete stock telemetry fails closed (ceilings: ${formatActiveCeilings(ceiling)}). Retry once telemetry recovers, or pass a structured admissionException ({category, reason, owner}) for an urgent critical item. Direct gh CLI and browser UI writes are not enforced by this MCP gate.`;
        return refuse('Queue Stock Telemetry Unavailable', 'QUEUE_STOCK_UNKNOWN', message, {
            status: 'held-unknown', reasonCode: 'stock-telemetry-unavailable', stock
        })
    }

    const projectedOpenIssues = openIssues + 1,
          issuesOverLimit     = hasIssueCeiling && projectedOpenIssues > maxOpenIssues,
          prsOverLimit        = hasPrCeiling && openPullRequests > maxOpenPullRequests;

    if (!issuesOverLimit && !prsOverLimit) {
        return admit({
            status    : 'admitted',
            reasonCode: 'stock-within-limits',
            stock     : {openIssues, openPullRequests, projectedOpenIssues, state: 'green'},
            exception : exceptionCheck.normalized
        })
    }

    const reasonCode = issuesOverLimit && prsOverLimit
        ? 'issues-and-prs-ceiling-exceeded'
        : issuesOverLimit
            ? (openIssues > maxOpenIssues ? 'issues-ceiling-exceeded' : 'projected-issues-ceiling-exceeded')
            : 'prs-ceiling-exceeded';

    const stock = {openIssues, openPullRequests, projectedOpenIssues, state: 'red'};

    if (exceptionCheck.present) {
        return admit({status: 'admitted-exception', reasonCode: 'named-exception', blockedBy: reasonCode, stock, exception: exceptionCheck.normalized})
    }

    const issueSummary = hasIssueCeiling
        ? `${openIssues} open issues (projected ${projectedOpenIssues} vs ceiling ${maxOpenIssues})`
        : `${openIssues} open issues (no open-issue cap)`;
    const prSummary = hasPrCeiling
        ? `${openPullRequests} open pull requests including drafts (ceiling ${maxOpenPullRequests})`
        : `${openPullRequests} open pull requests including drafts`;
    const message = `Discretionary issue creation in ${repoLabel} is deferred due to queue pressure (${reasonCode}): observed ${issueSummary} and ${prSummary}. Drain existing open pull requests${hasIssueCeiling ? ' or issues' : ''} before filing discretionary issues, or pass a structured admissionException ({category, reason, owner}) for an urgent critical item. Direct gh CLI and browser UI writes are not enforced by this MCP gate.`;
    return refuse('Queue Stock Admission Deferred', 'QUEUE_PRESSURE_DEFERRED', message, {status: 'deferred', reasonCode, stock})
}

/**
 * @summary Reads fresh separate open-issue and open-PR counts through the injected query seam and
 * evaluates queue-stock admission, failing closed on query errors or incomplete responses.
 *
 * @param {Object}   options
 * @param {Function} options.queryRepoStock       Async reader returning `{repository: {issues: {totalCount}, pullRequests: {totalCount}}}`.
 * @param {String}   options.repo                 Target `owner/name` repository coordinate.
 * @param {Object}   [options.ceiling]            Active `{maxOpenIssues, maxOpenPullRequests}` ceiling.
 * @param {*}        [options.admissionException] Optional structured critical exception.
 * @param {String}   [options.observedAt]         Optional ISO-8601 observation timestamp.
 * @returns {Promise<Object>} Evaluation result from {@link evaluateIssueStockAdmission}.
 */
export async function checkRepoIssueStockAdmission({queryRepoStock, repo, ceiling, admissionException, observedAt}) {
    let openIssues, openPullRequests, stockError;

    try {
        const data       = await queryRepoStock(),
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

    return evaluateIssueStockAdmission({openIssues, openPullRequests, stockError, admissionException, repo, ceiling, observedAt})
}
