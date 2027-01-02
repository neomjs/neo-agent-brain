/**
 * Pure public-repository maintainer self-claim policy for governed GitHub owners (`neomjs`).
 *
 * Enforces the four-reason self-claim guard at `IssueService#createIssue` and
 * `IssueService#assignIssue` for governed owners (`GOVERNED_SELF_CLAIM_OWNERS`, currently
 * `['neomjs']`), matching live agent-seat logins supplied from the plane's identity graph
 * (via Memory Core), exempting unmanaged repository owners, `epic`-labeled issues, private
 * repositories, outside contributors, and pre-existing assignees, failing closed on governed
 * public repos when repository visibility or the plane maintainer roster cannot be verified
 * (while still admitting valid `selfClaimReason` payloads during outages), and formatting
 * GitHub-visible persistence records.
 *
 * @module ai/services/github-workflow/shared/selfClaimGuard
 * @summary Pure E.1 maintainer self-claim validator, governed-owner evaluator (`neomjs`), and GitHub persistence formatter.
 */

/**
 * GitHub repository owners governed by the E.1 public-repository self-claim rule.
 * Repositories under any other owner are admitted without querying the plane maintainer roster.
 * @type {ReadonlyArray<String>}
 */
export const GOVERNED_SELF_CLAIM_OWNERS = Object.freeze([
    'neomjs'
]);

export const SELF_CLAIM_REASON_CATEGORIES = Object.freeze([
    'live-blocker',
    'blocks-wave',
    'maintainer-only-surface',
    'operator-directed'
]);

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * @summary Returns true when `repo` (`owner/name`) belongs to a governed owner (default `['neomjs']`, case-insensitive).
 * Repositories under other owners, as well as absent or malformed coordinates, return `false`.
 * @param {String}                            repo                                       Target `owner/name` repository coordinate.
 * @param {ReadonlyArray<String>|Set<String>} [governedOwners=GOVERNED_SELF_CLAIM_OWNERS] Governed GitHub owner list.
 * @returns {Boolean}
 */
export function isGovernedSelfClaimRepo(repo, governedOwners = GOVERNED_SELF_CLAIM_OWNERS) {
    if (typeof repo !== 'string') return false;
    const parts = repo.trim().split('/');
    if (parts.length !== 2) return false;

    const owner = parts[0].trim().toLowerCase(),
          name  = parts[1].trim();
    if (!owner || !name) return false;

    const owners = governedOwners instanceof Set || Array.isArray(governedOwners) ? [...governedOwners] : [];
    return owners.some(entry => typeof entry === 'string' && entry.trim().toLowerCase() === owner);
}

/**
 * @summary Normalizes a GitHub login or handle by trimming, stripping leading `@`, and lowercasing.
 * @param {*} login Raw login or handle.
 * @returns {String}
 */
export function normalizeLogin(login) {
    if (typeof login !== 'string') return '';
    return login.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * @summary Returns true when the label list contains an `epic` label (case-insensitive).
 * @param {Array<String|Object>} [labels=[]] Label names or `{name}` nodes.
 * @returns {Boolean}
 */
export function isEpicLabelSet(labels = []) {
    if (!Array.isArray(labels)) return false;

    return labels.some(label => {
        const name = typeof label === 'string' ? label : label?.name;
        return typeof name === 'string' && name.trim().toLowerCase() === 'epic';
    });
}

/**
 * @summary Returns deduplicated newly assigned logins from `assignees` not already in `existingAssignees`.
 * @param {String[]} [assignees=[]]                 Requested assignee logins (post-`@me` resolution).
 * @param {Object}   [options]
 * @param {String[]} [options.existingAssignees=[]] Already-assigned logins on the issue.
 * @returns {String[]}
 */
export function findNewAssignees(assignees = [], {existingAssignees = []} = {}) {
    if (!Array.isArray(assignees) || assignees.length === 0) return [];

    const existing = new Set((Array.isArray(existingAssignees) ? existingAssignees : []).map(normalizeLogin).filter(Boolean));
    const added    = [];
    const seen     = new Set();

    for (const login of assignees) {
        const normalized = normalizeLogin(login);
        if (!normalized || seen.has(normalized) || existing.has(normalized)) continue;
        seen.add(normalized);
        added.push(login);
    }

    return added;
}

/**
 * @summary Returns newly assigned plane agent-maintainer logins from `assignees`.
 * Logins already present in `existingAssignees` are excluded so the guard applies prospectively
 * without retroactively blocking pre-cutover seat assignments.
 * @param {String[]}         [assignees=[]]                 Requested assignee logins (post-`@me` resolution).
 * @param {Object}           [options]
 * @param {String[]}         [options.existingAssignees=[]] Already-assigned logins on the issue.
 * @param {Set<String>|null} [options.maintainerLogins]     Normalized agent-seat login set from the plane identity graph.
 * @returns {String[]}
 */
export function findMaintainerAssignees(assignees = [], {existingAssignees = [], maintainerLogins = null} = {}) {
    if (!(maintainerLogins instanceof Set) || maintainerLogins.size === 0) return [];

    return findNewAssignees(assignees, {existingAssignees})
        .filter(login => maintainerLogins.has(normalizeLogin(login)));
}

/**
 * @summary Validates an optional structured `selfClaimReason` (`{category, detail}`).
 * @param {*} selfClaimReason Caller-supplied payload.
 * @returns {{present: Boolean, valid: Boolean, normalized?: Object|null, code?: String, message?: String}}
 */
export function validateSelfClaimReason(selfClaimReason) {
    if (selfClaimReason == null) return {present: false, valid: true, normalized: null};

    const allowed = SELF_CLAIM_REASON_CATEGORIES.join(', ');
    const invalid = message => ({present: true, valid: false, code: 'INVALID_SELF_CLAIM_REASON', message});

    if (!isPlainObject(selfClaimReason)) {
        return invalid(`Invalid selfClaimReason: expected a plain object {category, detail} with category in [${allowed}].`);
    }

    const {category, detail} = selfClaimReason;
    const trimmedDetail      = typeof detail === 'string' ? detail.trim() : '';

    if (typeof category !== 'string' || !SELF_CLAIM_REASON_CATEGORIES.includes(category)) {
        return invalid(`Invalid selfClaimReason.category ${JSON.stringify(category)}: expected one of [${allowed}].`);
    }
    if (!trimmedDetail) {
        return invalid('Invalid selfClaimReason.detail: expected a non-empty factual justification string.');
    }

    return {present: true, valid: true, normalized: {category, detail: trimmedDetail}};
}

/**
 * @summary Evaluates the `E.1` public-repository maintainer self-claim guard for governed owners (`neomjs`) against a supplied agent login set.
 * Short-circuits on invalid `selfClaimReason`, zero new assignees, unmanaged repository owners, `epic` labels,
 * and `isPrivate === true`. On governed public or unknown-visibility non-epic assignments, refuses unreasoned
 * claims fail-closed (`MAINTAINER_ROSTER_UNAVAILABLE`) when `maintainerLogins` is not a `Set` while admitting
 * and persisting valid `selfClaimReason` payloads conservatively so outages cannot deadlock incident filing.
 * @param {Object}                            [options]
 * @param {String[]}                          [options.assignees=[]]         Resolved target assignee logins.
 * @param {String[]}                          [options.existingAssignees=[]] Existing assignee logins (prospective cutover).
 * @param {Array}                             [options.labels=[]]            Issue labels (strings or `{name}` objects).
 * @param {Boolean|null}                      [options.isPrivate]            GraphQL `repository.isPrivate`; non-boolean fails closed.
 * @param {*}                                 [options.selfClaimReason]      Caller-supplied `{category, detail}`.
 * @param {String}                            [options.repo]                 Target `owner/name` coordinate for scope check and diagnostics.
 * @param {Set<String>|null}                  [options.maintainerLogins]     Normalized plane agent login set, or `null` when unavailable.
 * @param {ReadonlyArray<String>|Set<String>} [options.governedOwners]       Governed owner list (default {@link GOVERNED_SELF_CLAIM_OWNERS}).
 * @returns {Object} Verdict `{allowed, persist?, selfClaimReason?, matchedMaintainers?, exemptReason?, rosterUnavailable?, error?, code?, message?, details?}`.
 */
export function evaluatePublicSelfClaim({assignees = [], existingAssignees = [], labels = [], isPrivate, selfClaimReason, repo, maintainerLogins = null, governedOwners = GOVERNED_SELF_CLAIM_OWNERS} = {}) {
    const validation = validateSelfClaimReason(selfClaimReason);
    if (!validation.valid) {
        return {
            allowed: false,
            error  : 'Invalid Self-Claim Reason',
            code   : validation.code,
            message: validation.message,
            details: {allowedCategories: SELF_CLAIM_REASON_CATEGORIES}
        };
    }

    const newAssignees = findNewAssignees(assignees, {existingAssignees});
    if (newAssignees.length === 0) {
        return {allowed: true, persist: false, exemptReason: 'no-new-maintainer-assignee', matchedMaintainers: []};
    }

    if (!isGovernedSelfClaimRepo(repo, governedOwners)) {
        return {allowed: true, persist: false, exemptReason: 'unmanaged-owner', matchedMaintainers: []};
    }

    if (isEpicLabelSet(labels)) {
        const matchedMaintainers = maintainerLogins instanceof Set ? findMaintainerAssignees(newAssignees, {maintainerLogins}) : [];
        return {allowed: true, persist: false, exemptReason: 'epic', matchedMaintainers};
    }

    if (isPrivate === true) {
        const matchedMaintainers = maintainerLogins instanceof Set ? findMaintainerAssignees(newAssignees, {maintainerLogins}) : [];
        return {allowed: true, persist: false, exemptReason: 'private-repo', matchedMaintainers};
    }

    const repoLabel = typeof repo === 'string' && repo.trim() ? repo.trim() : 'the target repository';
    const allowed   = SELF_CLAIM_REASON_CATEGORIES.join(', ');

    if (!(maintainerLogins instanceof Set)) {
        if (!validation.present) {
            return {
                allowed: false,
                error  : 'Maintainer Roster Unavailable',
                code   : 'MAINTAINER_ROSTER_UNAVAILABLE',
                message: `Cannot verify whether new assignee(s) [${newAssignees.join(', ')}] in ${repoLabel} belong to the plane's agent maintainer roster because Memory Core identity data is unavailable. Failing closed: leave the issue unassigned or supply selfClaimReason ({category, detail}) with category in [${allowed}].`,
                details: {repo: repoLabel, newAssignees, allowedCategories: SELF_CLAIM_REASON_CATEGORIES}
            };
        }

        return {
            allowed           : true,
            persist           : true,
            selfClaimReason   : validation.normalized,
            matchedMaintainers: newAssignees,
            rosterUnavailable : true
        };
    }

    const matchedMaintainers = findMaintainerAssignees(newAssignees, {maintainerLogins});
    if (matchedMaintainers.length === 0) {
        return {allowed: true, persist: false, exemptReason: 'no-new-maintainer-assignee', matchedMaintainers};
    }

    if (!validation.present) {
        if (typeof isPrivate !== 'boolean') {
            return {
                allowed: false,
                error  : 'Repository Visibility Unavailable',
                code   : 'REPO_VISIBILITY_UNKNOWN',
                message: `Cannot verify whether ${repoLabel} is private before assigning maintainer seat(s) [${matchedMaintainers.join(', ')}]. Unknown visibility fails closed: leave the issue unassigned or supply selfClaimReason ({category, detail}) with category in [${allowed}].`,
                details: {repo: repoLabel, matchedMaintainers, allowedCategories: SELF_CLAIM_REASON_CATEGORIES}
            };
        }

        return {
            allowed: false,
            error  : 'Self-Claim Reason Required',
            code   : 'SELF_CLAIM_REASON_REQUIRED',
            message: `Public-repository non-epic issue assignment to maintainer seat(s) [${matchedMaintainers.join(', ')}] in ${repoLabel} requires selfClaimReason ({category, detail}) with category in [${allowed}]. File unassigned by default unless one of the four E.1 reasons applies.`,
            details: {repo: repoLabel, matchedMaintainers, allowedCategories: SELF_CLAIM_REASON_CATEGORIES}
        };
    }

    return {
        allowed        : true,
        persist        : true,
        selfClaimReason: validation.normalized,
        matchedMaintainers
    };
}

/**
 * @summary Resolves the plane agent maintainer login set on demand and evaluates the public-repository self-claim guard for governed owners (`neomjs`).
 * Short-circuits before calling `readMaintainerLogins` on invalid `selfClaimReason`, zero new assignees, unmanaged
 * repository owners, `epic` labels, or private repositories (`isPrivate === true`). Missing, throwing, or non-`Set`
 * roster reads on governed public repos fail closed to `null`.
 * @param {Object}                            [options]                           Guard inputs forwarded to {@link evaluatePublicSelfClaim}.
 * @param {Object}                            [dependencies]                      Internal roster/scope seam (never MCP caller input).
 * @param {Function}                          [dependencies.readMaintainerLogins] Async `() => Promise<Set<String>|null>` plane roster reader.
 * @param {Set<String>|null}                  [dependencies.maintainerLogins]     Pre-resolved normalized agent login set for direct seams.
 * @param {ReadonlyArray<String>|Set<String>} [dependencies.governedOwners]       Optional governed owner override (default {@link GOVERNED_SELF_CLAIM_OWNERS}).
 * @returns {Promise<Object>} Verdict from {@link evaluatePublicSelfClaim}.
 */
export async function evaluatePublicSelfClaimWithRoster(options = {}, dependencies = {}) {
    const {assignees = [], existingAssignees = [], labels = [], isPrivate, selfClaimReason, repo} = options || {};
    const governedOwners = dependencies?.governedOwners ?? GOVERNED_SELF_CLAIM_OWNERS;

    if (!validateSelfClaimReason(selfClaimReason).valid
        || findNewAssignees(assignees, {existingAssignees}).length === 0
        || !isGovernedSelfClaimRepo(repo, governedOwners)
        || isEpicLabelSet(labels)
        || isPrivate === true
    ) {
        return evaluatePublicSelfClaim({...options, maintainerLogins: null, governedOwners});
    }

    let maintainerLogins = null;

    if (typeof dependencies?.readMaintainerLogins === 'function') {
        try {
            const resolved = await dependencies.readMaintainerLogins();
            maintainerLogins = resolved instanceof Set ? resolved : null;
        } catch {
            maintainerLogins = null;
        }
    } else if (dependencies?.maintainerLogins instanceof Set) {
        maintainerLogins = dependencies.maintainerLogins;
    }

    return evaluatePublicSelfClaim({...options, maintainerLogins, governedOwners});
}

/**
 * @summary Appends a structured GitHub-visible self-claim footer line to an issue body.
 * @param {String}   body               Base issue body text.
 * @param {Object}   selfClaimReason    Validated `{category, detail}`.
 * @param {String[]} matchedMaintainers Maintainer logins admitted under the reason.
 * @returns {String}
 */
export function appendSelfClaimReasonFooter(body, selfClaimReason, matchedMaintainers = []) {
    const handles = matchedMaintainers.map(u => `\`@${normalizeLogin(u)}\``).join(', ');
    const footer  = `Self-claim reason: \`${selfClaimReason.category}\` — ${selfClaimReason.detail}`
        + (handles ? ` (assignees: ${handles})` : '');
    const trimmed = typeof body === 'string' ? body.trimEnd() : '';

    return trimmed ? `${trimmed}\n\n${footer}` : footer;
}

/**
 * @summary Formats a GitHub-visible audit comment recording a public-repo maintainer self-claim.
 * @param {String[]} matchedMaintainers Maintainer logins admitted under the reason.
 * @param {Object}   selfClaimReason    Validated `{category, detail}`.
 * @returns {String}
 */
export function formatSelfClaimAuditComment(matchedMaintainers, selfClaimReason) {
    return [
        `**\`[self-claim-reason]\` public-repo maintainer assignment**`,
        ``,
        `**Assignees:** ${matchedMaintainers.map(u => `\`@${normalizeLogin(u)}\``).join(', ')}`,
        `**Category:** \`${selfClaimReason.category}\``,
        `**Detail:** ${selfClaimReason.detail}`,
        ``,
        `*Persisted \`selfClaimReason\` audit trail for public-repo maintainer seat assignments.*`
    ].join('\n');
}

/**
 * @summary Persists an accepted `selfClaimReason` as a GitHub-visible audit comment and reports
 * whether the comment landed. Comment failures never roll back a succeeded assignee mutation; on
 * failure, returns a caller-visible warning carrying the exact comment text to post manually.
 * @param {Object}      options
 * @param {Function}    options.postComment        Async `(subjectId, body) => Promise<void>` writer.
 * @param {Function}    options.getIssueNodeId     Async `() => Promise<String|null>` fallback resolver.
 * @param {Number}      options.issueNumber        Issue number for logging.
 * @param {String[]}    options.matchedMaintainers Maintainer logins admitted under the reason.
 * @param {Object}      options.selfClaimReason    Validated `{category, detail}`.
 * @param {String}      options.repoFullName       `owner/name` coordinate for logging.
 * @param {String|null} [options.issueNodeId=null] Pre-fetched issue node ID from `GET_ISSUE_ASSIGNEES`.
 * @param {Object}      [options.logger]           Optional logger (`info`, `warn`, `error`).
 * @returns {Promise<{persisted: Boolean, warning?: {message: String, commentBody: String, error?: String}}>}
 */
export async function persistSelfClaimAuditComment({postComment, getIssueNodeId, issueNumber, matchedMaintainers, selfClaimReason, repoFullName, issueNodeId = null, logger}) {
    const body = formatSelfClaimAuditComment(matchedMaintainers, selfClaimReason);

    try {
        const subjectId = issueNodeId || await getIssueNodeId();
        if (!subjectId) {
            const message = `Could not resolve node ID for ${repoFullName}#${issueNumber}; self-claim reason comment was not persisted. Post it manually.`;
            logger?.warn(message);
            return {persisted: false, warning: {message, commentBody: body}};
        }
        await postComment(subjectId, body);
        logger?.info(`Posted self-claim audit comment on ${repoFullName}#${issueNumber}`);
        return {persisted: true};
    } catch (error) {
        const reason  = error?.message || String(error);
        const message = `Assignee mutation succeeded on ${repoFullName}#${issueNumber}, but persisting the self-claim reason comment failed (${reason}). Post it manually.`;
        logger?.error(`Error posting self-claim audit comment on ${repoFullName}#${issueNumber} — assignee mutation already succeeded:`, error);
        return {persisted: false, warning: {message, error: reason, commentBody: body}};
    }
}
