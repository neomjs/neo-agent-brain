/**
 * @module ai/services/fleet/gitlabActivityReader
 * @summary Reads recent GitLab merge-request and issue activity for registered GitLab seats from
 * each seat's own bare `https` `forgeHost` using that seat's own PAT (`resolveCredential(seat.id)`),
 * mapping them into Fleet cockpit activity events under `gitlab-workflow:merge-requests` and
 * `gitlab-workflow:issues` (`FLEET_COCKPIT_SOURCES`).
 *
 * Isolation guarantees:
 * - Zero network I/O and returns `null` (inactive slot) when no GitLab seats are registered.
 * - Never falls back to `gitlab.com`; a missing/invalid `forgeHost` or missing PAT fails closed
 *   for that seat without touching other seats or other forges.
 * - Every error is redacted through {@link module:ai/services/fleet/redactCredentials} and bounded.
 * - Runs in its own composer slot (`FLEET_ACTIVITY_SLOTS.gitlab`), so a GitLab outage never
 *   degrades GitHub (`pr-lane`) or A2A (`a2a`).
 */

import {FLEET_COCKPIT_SOURCES}                              from '../../../src/fleet/contract/cockpit.mjs';
import {
    LIST_ASSIGNED_ACTIVITY_ISSUES,
    LIST_PROJECT_ACTIVITY_ISSUES
}                                                           from '../gitlab-workflow/queries/issueQueries.mjs';
import {LIST_PROJECT_ACTIVITY_MRS, LIST_USER_ACTIVITY_MRS}  from '../gitlab-workflow/queries/mrQueries.mjs';
import {createFleetCockpitEvent, createFleetCockpitEventId} from './fleetCockpitStatus.mjs';
import {DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT}                 from './fleetPrLaneActivityAdapter.mjs';
import {
    asArray,
    createGitLabGraphqlQuery,
    getPositiveInt,
    getUsername,
    gitlabProjectsOf,
    normalizeGitLabForgeHost,
    normalizeReason,
    normalizeUpper,
    resolveGitLabProjectPath,
    toIsoString
}                                                           from './gitlabOpenWorkProducer.mjs';

export const DEFAULT_GITLAB_ACTIVITY_LIMIT      = 50;
export const DEFAULT_GITLAB_ACTIVITY_TIMEOUT_MS = 15000;

const
    MR_STATE_MAP    = Object.freeze({OPENED: 'OPEN', OPEN: 'OPEN', MERGED: 'MERGED', CLOSED: 'CLOSED', LOCKED: 'LOCKED'}),
    ISSUE_STATE_MAP = Object.freeze({OPENED: 'OPEN', OPEN: 'OPEN', CLOSED: 'CLOSED'}),
    MR_PATH_SPEC    = Object.freeze({sigil: '!', segment: 'merge_requests'}),
    ISSUE_PATH_SPEC = Object.freeze({sigil: '#', segment: 'issues'});

/**
 * @summary Converts GitLab merge-request nodes into bounded Fleet cockpit activity events under
 * `FLEET_COCKPIT_SOURCES.gitlabMr` (`gitlab-workflow:merge-requests`).
 * @param {Object[]}    [mrs=[]]
 * @param {Object}      [options={}]
 * @param {Date|String} [options.capturedAt] Fallback timestamp.
 * @param {String|null} [options.forgeHost=null] Seat's normalized `https` GitLab origin.
 * @param {String|null} [options.projectPath=null] Fallback project full path.
 * @returns {Object[]}
 */
export function createGitLabMrActivityEvents(mrs = [], {capturedAt = new Date(), forgeHost = null, projectPath = null} = {}) {
    const origin = normalizeGitLabForgeHost(forgeHost);

    return asArray(mrs)
        .filter(Boolean)
        .map(mr => {
            const
                number = getPositiveInt(mr.iid ?? mr.number),
                slug   = resolveGitLabProjectPath(mr, projectPath, MR_PATH_SPEC);

            if (number === null) return null;

            const
                author         = getUsername(mr.author),
                title          = typeof mr.title === 'string' && mr.title.trim() ? mr.title.trim() : null,
                body           = typeof mr.description === 'string' ? mr.description : (typeof mr.body === 'string' ? mr.body : ''),
                state          = MR_STATE_MAP[normalizeUpper(mr.state)] ?? null,
                reviewDecision = deriveReviewDecision(mr),
                identity       = qualifyGitLabIdentity(origin, slug, '!', number);

            return createFleetCockpitEvent({
                eventId   : createFleetCockpitEventId(FLEET_COCKPIT_SOURCES.gitlabMr, identity),
                type      : 'pr-activity',
                source    : FLEET_COCKPIT_SOURCES.gitlabMr,
                agentId   : author,
                confidence: 'observed',
                occurredAt: toIsoString(mr.updatedAt ?? mr.updated_at ?? mr.mergedAt ?? mr.merged_at ?? mr.closedAt ?? mr.closed_at ?? mr.createdAt ?? mr.created_at, capturedAt),
                payload   : {
                    kind : 'merge-request',
                    forge: 'gitlab',
                    ...(origin ? {forgeHost: origin} : {}),
                    number,
                    repo          : slug,
                    repoSlug      : slug,
                    title,
                    url           : mr.webUrl ?? mr.web_url ?? null,
                    state,
                    author,
                    reviewDecision,
                    isDraft       : Boolean(mr.draft ?? mr.workInProgress ?? mr.work_in_progress),
                    relatedPrs    : [number],
                    relatedTickets: extractRefs(`${title || ''} ${body}`)
                }
            })
        })
        .filter(Boolean)
}

/**
 * @summary Converts GitLab issue nodes into bounded Fleet cockpit activity events under
 * `FLEET_COCKPIT_SOURCES.gitlabIssue` (`gitlab-workflow:issues`).
 * @param {Object[]}    [issues=[]]
 * @param {Object}      [options={}]
 * @param {Date|String} [options.capturedAt] Fallback timestamp.
 * @param {String|null} [options.forgeHost=null] Seat's normalized `https` GitLab origin.
 * @param {String|null} [options.projectPath=null] Fallback project full path.
 * @returns {Object[]}
 */
export function createGitLabIssueActivityEvents(issues = [], {capturedAt = new Date(), forgeHost = null, projectPath = null} = {}) {
    const origin = normalizeGitLabForgeHost(forgeHost);

    return asArray(issues)
        .filter(Boolean)
        .map(issue => {
            const
                number = getPositiveInt(issue.iid ?? issue.number),
                slug   = resolveGitLabProjectPath(issue, projectPath, ISSUE_PATH_SPEC);

            if (number === null) return null;

            const
                title     = typeof issue.title === 'string' && issue.title.trim() ? issue.title.trim() : null,
                body      = typeof issue.description === 'string' ? issue.description : (typeof issue.body === 'string' ? issue.body : ''),
                assignees = extractUsernames(issue.assignees?.nodes ?? issue.assignees),
                author    = getUsername(issue.author),
                labels    = extractLabels(issue.labels?.nodes ?? issue.labels),
                state     = ISSUE_STATE_MAP[normalizeUpper(issue.state)] ?? null,
                identity  = qualifyGitLabIdentity(origin, slug, '#', number);

            return createFleetCockpitEvent({
                eventId   : createFleetCockpitEventId(FLEET_COCKPIT_SOURCES.gitlabIssue, identity),
                type      : 'issue-activity',
                source    : FLEET_COCKPIT_SOURCES.gitlabIssue,
                agentId   : assignees[0] || author || null,
                confidence: 'observed',
                occurredAt: toIsoString(issue.updatedAt ?? issue.updated_at ?? issue.closedAt ?? issue.closed_at ?? issue.createdAt ?? issue.created_at, capturedAt),
                payload   : {
                    kind : 'issue',
                    forge: 'gitlab',
                    ...(origin ? {forgeHost: origin} : {}),
                    number,
                    repo          : slug,
                    repoSlug      : slug,
                    title,
                    url           : issue.webUrl ?? issue.web_url ?? null,
                    state,
                    assignees,
                    labels,
                    relatedTickets: extractRefs(`${title || ''} ${body}`)
                }
            })
        })
        .filter(Boolean)
}

/**
 * @summary Builds one bounded GitLab cockpit activity snapshot from already-read GitLab merge
 * requests and issues. Pure — performs no I/O.
 * @param {Object}            [options={}]
 * @param {Object[]}          [options.mrs=[]]
 * @param {Object[]}          [options.issues=[]]
 * @param {Error|String|null} [options.error=null]
 * @param {String[]}          [options.partialFailures=[]]
 * @param {Date|String}       [options.capturedAt]
 * @param {Number}            [options.limit=50]
 * @param {String|null}       [options.forgeHost=null]
 * @param {String|null}       [options.projectPath=null]
 * @returns {{capability: Object, counts: Object[], events: Object[]}}
 */
export function createGitLabActivitySnapshot({
    mrs             = [],
    issues          = [],
    error           = null,
    partialFailures = [],
    capturedAt      = new Date(),
    limit           = DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT,
    forgeHost       = null,
    projectPath     = null
} = {}) {
    const observedAt = toIsoString(capturedAt);

    if (error) {
        return buildActivityResult({capturedAt: observedAt, reason: normalizeReason(error), degraded: true})
    }

    const
        failures = asArray(partialFailures).filter(Boolean).map(normalizeReason),
        events   = dedupeAndBound([
            ...createGitLabMrActivityEvents(mrs, {capturedAt: observedAt, forgeHost, projectPath}),
            ...createGitLabIssueActivityEvents(issues, {capturedAt: observedAt, forgeHost, projectPath})
        ], limit);

    return buildActivityResult({capturedAt: observedAt, events, failures})
}

/**
 * @summary Builds the injectable GitLab activity reader for `wireFleetActivityReadSource` and
 * `createFleetActivityReadSource`. Returns `null` with zero network I/O when no GitLab seats are
 * registered; reads each GitLab seat strictly from its own `forgeHost` using its own PAT.
 * @param {Object}   options
 * @param {Function} options.listDefinitions   `() => Object[]`
 * @param {Function} options.resolveCredential `(agentId) => String|null`
 * @param {Function} [options.createQuery]     `({forgeHost, token, seat}) => query`
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {Number}   [options.timeoutMs=15000]
 * @param {Function} [options.now]             `() => epoch ms`
 * @returns {Function} `async (params) => snapshot|null`
 */
export function createGitLabActivityReader({
    listDefinitions,
    resolveCredential,
    createQuery = ({forgeHost, token}) => createGitLabGraphqlQuery({forgeHost, token, fetchImpl, timeoutMs}),
    fetchImpl   = globalThis.fetch,
    timeoutMs   = DEFAULT_GITLAB_ACTIVITY_TIMEOUT_MS,
    now         = () => Date.now()
}) {
    return async (params = {}) => {
        const gitlabDefs = asArray(listDefinitions())
            .filter(definition => definition?.forge === 'gitlab' && definition.githubUsername);

        // Zero GitLab seats registered -> zero network I/O and inactive slot (AC-3 & AC-4)
        if (!gitlabDefs.length) {
            return null
        }

        const
            capturedAt = new Date(now()).toISOString(),
            bound      = Number.isInteger(params.limit) && params.limit > 0
                ? Math.min(params.limit, DEFAULT_GITLAB_ACTIVITY_LIMIT)
                : DEFAULT_GITLAB_ACTIVITY_LIMIT,
            collected  = [],
            failures   = [],
            queries    = new Map();

        await Promise.all(gitlabDefs.map(async definition => {
            const
                login     = String(definition.githubUsername).replace(/^@/, ''),
                seatLabel = `@${login}`,
                origin    = normalizeGitLabForgeHost(definition.forgeHost);

            if (!origin) {
                failures.push(`${seatLabel}: missing or invalid https forgeHost`);
                return
            }

            const token = resolveCredential(definition.id);

            if (typeof token !== 'string' || !token.trim()) {
                failures.push(`${seatLabel}: no readable GitLab PAT`);
                return
            }

            const
                trimmed  = token.trim(),
                cacheKey = `${origin}\0${trimmed}`;
            let query = queries.get(cacheKey);

            if (!query) {
                query = createQuery({forgeHost: origin, token: trimmed, seat: seatLabel});
                queries.set(cacheKey, query)
            }

            const projects = gitlabProjectsOf(definition);

            try {
                if (projects.length > 0) {
                    for (const projectPath of projects) {
                        const [mrData, issueData] = await Promise.all([
                            query(LIST_PROJECT_ACTIVITY_MRS,    {fullPath: projectPath, first: bound}),
                            query(LIST_PROJECT_ACTIVITY_ISSUES, {fullPath: projectPath, first: bound})
                        ]);

                        const
                            mrNodes    = mrData?.project?.mergeRequests?.nodes,
                            issueNodes = issueData?.project?.issues?.nodes;

                        if (!Array.isArray(mrNodes) || !Array.isArray(issueNodes)) {
                            throw new Error(`project '${projectPath}' answered without merge request or issue lists`)
                        }

                        collected.push(
                            ...createGitLabMrActivityEvents(mrNodes, {capturedAt, forgeHost: origin, projectPath}),
                            ...createGitLabIssueActivityEvents(issueNodes, {capturedAt, forgeHost: origin, projectPath})
                        )
                    }
                } else {
                    const [mrData, issueData] = await Promise.all([
                        query(LIST_USER_ACTIVITY_MRS,        {first: bound}),
                        query(LIST_ASSIGNED_ACTIVITY_ISSUES, {assigneeUsernames: [login], first: bound})
                    ]);

                    const
                        authoredMrs = mrData?.currentUser?.authoredMergeRequests?.nodes,
                        reviewMrs   = mrData?.currentUser?.reviewRequestedMergeRequests?.nodes,
                        issueNodes  = issueData?.issues?.nodes;

                    if (!Array.isArray(authoredMrs) || !Array.isArray(reviewMrs) || !Array.isArray(issueNodes)) {
                        throw new Error('GitLab instance answered without user merge request or issue lists')
                    }

                    collected.push(
                        ...createGitLabMrActivityEvents([...authoredMrs, ...reviewMrs], {capturedAt, forgeHost: origin}),
                        ...createGitLabIssueActivityEvents(issueNodes, {capturedAt, forgeHost: origin})
                    )
                }
            } catch (error) {
                failures.push(`${seatLabel}: ${normalizeReason(error)}`)
            }
        }));

        const events = dedupeAndBound(
            collected,
            Number.isInteger(params.limit) && params.limit > 0 ? params.limit : DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT
        );

        return buildActivityResult({capturedAt, events, failures})
    }
}

function buildActivityResult({capturedAt, events = [], failures = [], reason = null, degraded = false}) {
    const isDegraded = degraded || failures.length > 0;

    return {
        capability: {
            source    : FLEET_COCKPIT_SOURCES.gitlabMr,
            state     : isDegraded ? 'degraded' : 'wired',
            confidence: isDegraded ? (events.length > 0 ? 'observed' : 'none') : 'observed',
            capturedAt,
            reason    : isDegraded ? (reason ?? normalizeReason(failures.join(' · '))) : null
        },
        counts: [],
        events
    }
}

function deriveReviewDecision(mr) {
    const
        detailed    = normalizeUpper(mr?.detailedMergeStatus ?? mr?.detailed_merge_status),
        reviewers   = asArray(mr?.reviewers?.nodes ?? mr?.reviewers),
        approvers   = asArray(mr?.approvedBy?.nodes ?? mr?.approved_by?.nodes ?? mr?.approvedBy ?? mr?.approved_by),
        approverSet = new Set(approvers.map(getUsername).filter(Boolean).map(name => name.toLowerCase()));

    let hasChangesReq = detailed === 'REQUESTED_CHANGES',
        hasApproval   = approverSet.size > 0,
        hasPending    = false;

    for (const reviewer of reviewers) {
        const
            login       = getUsername(reviewer),
            interaction = reviewer?.mergeRequestInteraction ?? reviewer?.merge_request_interaction ?? null,
            reviewState = normalizeUpper(interaction?.reviewState);

        if (reviewState === 'REQUESTED_CHANGES') {
            hasChangesReq = true
        } else if (interaction?.approved === true || reviewState === 'APPROVED' || (login && approverSet.has(login.toLowerCase()))) {
            hasApproval = true
        } else if (reviewState !== 'REVIEWED') {
            hasPending = true
        }
    }

    if (hasChangesReq) return 'CHANGES_REQUESTED';
    if (hasApproval && mr?.approved !== false && !hasPending) return 'APPROVED';
    if (hasPending || detailed === 'NOT_APPROVED') return 'REVIEW_REQUIRED';

    return null
}

function dedupeAndBound(events, limit) {
    const seen = new Set();

    return events
        .sort((left, right) => String(right?.occurredAt ?? '').localeCompare(String(left?.occurredAt ?? '')))
        .filter(event => {
            if (!event?.eventId || seen.has(event.eventId)) return false;
            seen.add(event.eventId);
            return true
        })
        .slice(0, Math.max(0, limit))
}

function qualifyGitLabIdentity(origin, slug, sigil, number) {
    const ref = slug ? `${slug}${sigil}${number}` : `${sigil}${number}`;

    return origin ? `${origin}|${ref}` : ref
}

function extractUsernames(values) {
    return asArray(values).map(getUsername).filter(Boolean)
}

function extractLabels(values) {
    return asArray(values)
        .map(label => typeof label === 'string' ? label : (label?.title ?? label?.name ?? null))
        .filter(Boolean)
}

function extractRefs(text = '') {
    const refs = new Set();

    for (const match of String(text).matchAll(/#(\d+)/g)) {
        refs.add(Number(match[1]))
    }

    return [...refs].sort((a, b) => a - b)
}

export default createGitLabActivityReader;
