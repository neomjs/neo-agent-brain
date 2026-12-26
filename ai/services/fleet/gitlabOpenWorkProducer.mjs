/**
 * @module ai/services/fleet/gitlabOpenWorkProducer
 * @summary The GitLab open-work producer: reads each registered GitLab seat's open merge requests
 * (authored and review-requested) and recent terminal merge requests from that seat's own bare
 * `https` `forgeHost` using that seat's own PAT (`resolveCredential(seat.id)`), normalizes them
 * onto the forge-neutral {@link module:ai/services/fleet/openWorkReducer} row contract, and reduces
 * each pulse through `reduceOpenWork`.
 *
 * Security and isolation invariants:
 * - Zero network I/O and zero store writes when no GitLab seats are registered.
 * - Never falls back to `gitlab.com`: a missing or invalid `forgeHost` fails closed per seat.
 * - One seat's PAT is never presented to another seat's `forgeHost` or used to read another seat's
 *   work; every failure is redacted through {@link module:ai/services/fleet/redactReadFailure}.
 * - Runs independently of the GitHub open-work producer so a GitLab outage never degrades GitHub
 *   rows, quota certification, or wakes.
 */

import {
    LIST_PROJECT_OPEN_WORK_MRS,
    LIST_PROJECT_TERMINAL_MRS,
    LIST_USER_OPEN_WORK_MRS,
    LIST_USER_TERMINAL_MRS
}                                  from '../gitlab-workflow/queries/mrQueries.mjs';
import {presenceIdentityForAgent} from './fleetPresenceStateAdapter.mjs';
import {reduceOpenWork}           from './openWorkReducer.mjs';
import {isOnInstance}             from './provisionAgentRepo.mjs';
import {redactCredentials}        from './redactCredentials.mjs';
import {redactReadFailure}        from './redactReadFailure.mjs';
import {
    attachCredentialRefusal,
    classifyHttpCredentialRefusal,
    credentialRefusalOf
}                                  from './seatGitIdentity.mjs';

const
    /** @summary Default HTTP timeout per GitLab GraphQL request. */
    DEFAULT_TIMEOUT_MS    = 15000,
    /** @summary Maximum pages fetched per search list per pulse. */
    PAGE_BUDGET           = 4,
    /** @summary Page size per GraphQL list request. */
    PAGE_SIZE             = 50,
    /** @summary Transitions retained across pulses. */
    TRANSITION_WINDOW     = 500,
    /** @summary Overlap window for terminal merge-request catch-up reads. */
    OVERLAP_MS            = 10 * 60 * 1000,
    /** @summary Maximum characters retained in a normalized GitLab failure reason. */
    REASON_MAX            = 200,
    /** @summary Reference and URL segment descriptor for GitLab merge requests. */
    MR_PATH_SPEC          = Object.freeze({sigil: '!', segment: 'merge_requests'}),
    /** @summary Fail-closed host identity resolver when forgeHost is missing, invalid, or unqualified. */
    EMPTY_HOST_IDENTITIES = Object.freeze({
        complete: () => true,
        byLogin : () => null,
        byName  : () => null
    }),
    /** @summary Inactive baseline before any GitLab seat is read. */
    FRESH                 = Object.freeze({
        active     : false,
        snapshot   : null,
        observedAt : null,
        coverage   : 'unavailable',
        readers    : {},
        seatReads  : {},
        watermark  : null,
        reason     : null,
        detail     : null,
        transitions: []
    });

/**
 * GitLab `PipelineStatusEnum` values folded into the three open-work CI states.
 * @type {Readonly<Object<String, 'green'|'pending'|'red'>>}
 */
const PIPELINE_STATES = Object.freeze({
    CANCELED            : 'red',
    CANCELLED           : 'red',
    CREATED             : 'pending',
    FAILED              : 'red',
    PENDING             : 'pending',
    PREPARING           : 'pending',
    RUNNING             : 'pending',
    SCHEDULED           : 'pending',
    SUCCESS             : 'green',
    WAITING_FOR_CALLBACK: 'pending',
    WAITING_FOR_RESOURCE: 'pending'
});

const
    CONFLICT_STATUSES  = new Set(['CONFLICT', 'NEED_REBASE', 'CANNOT_BE_MERGED', 'CANNOT_BE_MERGED_RECHECK']),
    UNKNOWN_STATUSES   = new Set(['CHECKING', 'UNCHECKED', 'PREPARING', 'APPROVALS_SYNCING']),
    NON_CLEAN_STATUSES = new Set(['BLOCKED_STATUS', 'CI_MUST_PASS', 'CI_STILL_RUNNING', 'DISCUSSIONS_NOT_RESOLVED', 'DRAFT_STATUS', 'REQUESTED_CHANGES']),
    SEAT_MARK          = '(?:\\p{Extended_Pictographic}[\\p{Extended_Pictographic}\\u{200D}\\u{FE0F}]*\\s*)?',
    AUTHOR_LINE        = new RegExp(`^${SEAT_MARK}[*_]{0,2}Authored by\\s+${SEAT_MARK}([^(\\n.]+?)\\s*(?:\\(|\\.|[*_]+\\s*$|$)`, 'mu'),
    NAME_WRAPPERS      = '`*_';

/**
 * @summary Normalizes a GitLab seat's `forgeHost` to its bare `https` origin, or `null` when
 * missing or malformed. Never falls back to `gitlab.com`.
 * @param {*} value
 * @returns {String|null}
 */
export function normalizeGitLabForgeHost(value) {
    if (typeof value !== 'string' || !value.trim()) return null;

    try {
        const url = new URL(value.trim());

        return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
            ? url.origin
            : null
    } catch {
        return null
    }
}

/**
 * @summary Collects deduplicated GitLab project full paths from a seat's working and additional
 * repositories that live on the seat's own `forgeHost`.
 * @param {Object} seat Registry seat definition.
 * @returns {String[]}
 */
export function gitlabProjectsOf(seat) {
    const origin = normalizeGitLabForgeHost(seat?.forgeHost);

    if (!origin) return [];

    const
        instance = new URL(origin),
        slugs    = new Set();

    for (const repo of [seat?.metadata?.repo, ...asArray(seat?.metadata?.repos)]) {
        if (!repo?.repoSlug || typeof repo.repoSlug !== 'string') continue;

        const slug = repo.repoSlug.trim().replace(/^\/+|\/+$/g, '');

        if (!slug) continue;
        if (repo.forge && repo.forge !== 'gitlab') continue;
        if (repo.cloneUrl && !isOnInstance(repo.cloneUrl, instance)) continue;

        slugs.add(slug)
    }

    return [...slugs]
}

/**
 * @summary Resolves one authenticated GitLab GraphQL query function bound strictly to a bare
 * `https` `forgeHost` and one seat's PAT. Throws on missing/invalid host, missing token, HTTP
 * errors, or GraphQL errors with wire-classified `credentialRefusal` metadata and no token leak.
 * Fails closed against redirects (`redirect: 'error'`) so a PAT can never follow a 3xx cross-host.
 * @param {Object}      options
 * @param {String}      options.forgeHost Bare `https` origin of the seat's GitLab instance.
 * @param {String|null} options.token     The seat's GitLab PAT.
 * @param {Function}    [options.fetchImpl=globalThis.fetch]
 * @param {Number}      [options.timeoutMs=15000]
 * @returns {Function} `(query, variables) => Promise<Object>`
 */
export function createGitLabGraphqlQuery({forgeHost, token, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS}) {
    const origin = normalizeGitLabForgeHost(forgeHost);

    return async (query, variables = {}) => {
        if (!origin) throw new Error('GitLab seat has no valid https forgeHost');
        if (typeof token !== 'string' || !token.trim()) throw new Error('no GitLab token for this read');

        const
            response = await fetchImpl(`${origin}/api/graphql`, {
                method : 'POST',
                headers: {
                    Authorization : `Bearer ${token.trim()}`,
                    'Content-Type': 'application/json'
                },
                body    : JSON.stringify({query, variables}),
                redirect: 'error',
                signal  : AbortSignal.timeout(timeoutMs)
            }),
            payload  = await response.json().catch(() => null);

        if (!response.ok || payload?.errors?.length || !payload?.data) {
            const
                detailText = payload?.errors?.[0]?.message
                    ?? firstNonEmpty(payload?.message, payload?.error_description, response.ok ? null : response.statusText)
                    ?? 'no data',
                rawMessage = `GitLab GraphQL answered ${response.status}: ${detailText}`,
                message    = redactReadFailure(rawMessage) ?? `GitLab GraphQL answered ${response.status}`,
                classified = !response.ok
                    ? classifyHttpCredentialRefusal({status: response.status, headers: response.headers, body: payload})
                    : {cause: 'transport-unavailable', verdict: 'unanswered', status: response.status};

            throw attachCredentialRefusal(
                Object.assign(new Error(message), {status: response.status, verdict: classified.verdict}),
                {
                    surface: 'forge',
                    cause  : classified.cause,
                    verdict: classified.verdict,
                    status : classified.status,
                    reason : message
                }
            )
        }

        return payload.data
    }
}

/**
 * @summary Builds the GitLab seat readers for each pulse: one reader per registered GitLab seat,
 * bound strictly to that seat's own `forgeHost` and PAT (`resolveCredential(seat.id)`). Returns
 * `[]` with zero I/O when no GitLab seats are registered.
 * @param {Object}        options
 * @param {Function}      options.listDefinitions   `() => Object[]`
 * @param {Function}      options.resolveCredential `(agentId) => String|null`
 * @param {Function}      [options.createQuery]     `({forgeHost, token, seat}) => query`
 * @param {Function}      [options.fetchImpl=globalThis.fetch]
 * @param {Function|null} [options.readPresence=null]
 * @param {Number}        [options.timeoutMs=15000]
 * @returns {Function} `() => Promise<Object[]>`
 */
export function gitlabSeatReaders({
    listDefinitions,
    resolveCredential,
    createQuery  = ({forgeHost, token}) => createGitLabGraphqlQuery({forgeHost, token, fetchImpl, timeoutMs}),
    fetchImpl    = globalThis.fetch,
    readPresence = null,
    timeoutMs    = DEFAULT_TIMEOUT_MS
}) {
    return async () => {
        const gitlabDefs = asArray(listDefinitions())
            .filter(definition => definition?.forge === 'gitlab' && definition.githubUsername);

        if (!gitlabDefs.length) return [];

        const
            benched = await benchedIdentities(readPresence),
            queries = new Map();

        return gitlabDefs.map(definition => {
            const
                login        = String(definition.githubUsername).replace(/^@/, ''),
                seat         = `@${login}`,
                forgeHost    = normalizeGitLabForgeHost(definition.forgeHost),
                projects     = forgeHost ? gitlabProjectsOf(definition) : [],
                token        = forgeHost ? resolveCredential(definition.id) : null,
                trimmedToken = forgeHost && typeof token === 'string' ? token.trim() : '';
            let query = null;

            if (trimmedToken) {
                const cacheKey = `${forgeHost}\0${trimmedToken}`;

                query = queries.get(cacheKey) ?? createQuery({forgeHost, token: trimmedToken, seat});
                queries.set(cacheKey, query)
            }

            return {
                id     : definition.id,
                seat,
                login,
                forgeHost,
                projects,
                query,
                benched: benched.has(presenceIdentityForAgent(definition))
            }
        })
    }
}

/**
 * @summary Builds a forge+host-qualified GitLab seat identity resolver strictly from registered
 * GitLab seats (`definition.forge === 'gitlab'` with a valid normalized `forgeHost`). Never falls
 * back to an unqualified `login -> seat` map, GitHub-only seats, seats on another GitLab host,
 * or plane identity rows without a matching `(gitlab, forgeHost)` seat definition.
 * @param {Function} listDefinitions `() => Object[]`, read at each lookup.
 * @param {Function} [identityRows]  `() => Object[]|null`: plane `who_is_online` rows (`{identity, name}`), or `null` when unanswered.
 * @returns {{forge: 'gitlab', complete: Function, forHost: Function, byLogin: Function, byName: Function}}
 */
export function gitlabSeatIdentities(listDefinitions, identityRows = () => []) {
    const
        rows = () => {
            const current = identityRows?.();

            return Array.isArray(current) ? current : null
        },
        scopeHost = scope => typeof scope === 'string' ? scope : scope?.forgeHost ?? null,
        index     = () => {
            const
                byHostLogin = new Map(),
                byHostSeats = new Map();

            for (const definition of asArray(listDefinitions?.())) {
                if (definition?.forge !== 'gitlab' || !definition.githubUsername) continue;

                const
                    origin = normalizeGitLabForgeHost(definition.forgeHost),
                    login  = bareLogin(definition.githubUsername);

                if (!origin || !login) continue;

                const
                    seat  = `@${login}`,
                    key   = seatKey(origin, login),
                    seats = byHostSeats.get(origin) ?? new Set();

                if (!byHostLogin.has(key)) byHostLogin.set(key, seat);
                seats.add(seat.toLowerCase());
                byHostSeats.set(origin, seats)
            }

            return {byHostLogin, byHostSeats}
        },
        lookupLogin = (login, forgeHost) => {
            const
                origin = normalizeGitLabForgeHost(forgeHost),
                clean  = bareLogin(login);

            if (!origin || !clean) return null;

            return index().byHostLogin.get(seatKey(origin, clean)) ?? null
        },
        lookupName = (name, login, forgeHost) => {
            const
                origin  = normalizeGitLabForgeHost(forgeHost),
                current = rows();

            if (!origin || !current || typeof name !== 'string' || !name) return null;

            const hostSeats = index().byHostSeats.get(origin);

            if (!hostSeats?.size) return null;

            const
                cleanLogin = bareLogin(login).toLowerCase(),
                seats      = [...new Set(current
                    .filter(row => row?.name === name && typeof row.identity === 'string' && hostSeats.has(row.identity.toLowerCase()))
                    .map(row => row.identity))];

            return seats.length === 1
                ? seats[0]
                : seats.find(seat => bareLogin(seat).toLowerCase() === cleanLogin) ?? null
        },
        forHost = forgeHost => {
            const origin = normalizeGitLabForgeHost(forgeHost);

            if (!origin) return EMPTY_HOST_IDENTITIES;

            return {
                forge    : 'gitlab',
                forgeHost: origin,
                complete : () => rows() !== null,
                byLogin  : login => lookupLogin(login, origin),
                byName   : (name, login) => lookupName(name, login, origin)
            }
        };

    return {
        forge   : 'gitlab',
        complete: () => rows() !== null,
        forHost,
        byLogin : (login, scope = null) => lookupLogin(login, scopeHost(scope)),
        byName  : (name, login, scope = null) => lookupName(name, login, scopeHost(scope))
    }
}

/**
 * @summary Normalizes one open GitLab merge request into the forge-neutral
 * {@link module:ai/services/fleet/openWorkReducer} row contract so `reduceOpenWork`, `holderOf`,
 * and `projectOpenWork` handle GitLab MRs identically to GitHub PRs. Every identity lookup is
 * strictly scoped to `(gitlab, forgeHost)`; unqualified resolvers or missing hosts fail closed
 * so unmatched accounts stay external.
 * @param {Object} node GitLab merge-request GraphQL or REST-shaped node.
 * @param {{complete?: Function, forHost?: Function, forge?: String, forgeHost?: String, byName?: Function, byLogin?: Function}|null} identities
 * @param {Object} [options={}]
 * @param {String|null} [options.forgeHost=null] Seat's normalized `https` GitLab origin.
 * @param {String|null} [options.projectPath=null] Fallback project full path.
 * @returns {Object|null} Normalized open-work row, or `null` when `repo` or `iid` is unreadable.
 */
export function normalizeGitLabMergeRequest(node, identities, {forgeHost = null, projectPath = null} = {}) {
    const
        number = getPositiveInt(node?.iid ?? node?.number),
        repo   = resolveGitLabProjectPath(node, projectPath, MR_PATH_SPEC);

    if (number === null || !repo) return null;

    const
        origin                            = normalizeGitLabForgeHost(forgeHost),
        hostIdentities                    = scopedGitLabIdentities(identities, origin),
        key                               = `${origin ? `${origin}|` : 'gitlab:'}${repo}!${number}`,
        head                              = firstNonEmpty(node.diffHeadSha, node.diffRefs?.headSha, node.diff_refs?.head_sha, node.headPipeline?.sha, node.sha),
        base                              = firstNonEmpty(node.targetBranch, node.target_branch),
        title                             = typeof node.title === 'string' ? node.title.replace(/\s+/g, ' ').trim() || null : null,
        url                               = firstNonEmpty(node.webUrl, node.web_url),
        draft                             = Boolean(node.draft ?? node.workInProgress ?? node.work_in_progress),
        pipelineKey                       = normalizeUpper(node.headPipeline?.status ?? node.pipeline?.status),
        ci                                = pipelineKey ? (PIPELINE_STATES[pipelineKey] ?? null) : null,
        updatedAt                         = toIsoString(node.updatedAt ?? node.updated_at ?? node.createdAt ?? node.created_at, null),
        {mergeable, mergeState, blocked}  = mergeabilityOf(node),
        {owner, ownerName, ownerComplete} = ownerOfGitLabMr(node, hostIdentities),
        reviewersConn                     = connectionOf(node.reviewers),
        approversConn                     = connectionOf(node.approvedBy ?? node.approved_by),
        approverSet                       = new Set(),
        approverEntries                   = [],
        requested                         = [],
        reviews                           = [],
        opinions                          = [],
        seenOpinion                       = new Set(),
        seenReview                        = new Set(),
        pushOpinion                       = (reviewer, state, botField, lower = null) => {
            opinions.push({reviewer, state, onHead: true, at: updatedAt, ...botField});
            if (lower) seenOpinion.add(lower);

            if (!lower || !seenReview.has(lower)) {
                reviews.push({reviewer, state, onHead: true, ...botField});
                if (lower) seenReview.add(lower)
            }
        };

    let reviewersResolved = true,
        approversResolved = true;

    for (const approver of approversConn.nodes) {
        const login = getUsername(approver);

        if (!login) {
            approversResolved = false;
            continue
        }

        const lower = login.toLowerCase();

        approverSet.add(lower);
        approverEntries.push({approver, login, lower})
    }

    for (const reviewer of reviewersConn.nodes) {
        const login = getUsername(reviewer);

        if (!login) {
            reviewersResolved = false;
            continue
        }

        const
            lower       = login.toLowerCase(),
            reviewerKey = hostIdentities.byLogin(login) ?? `login:${login}`,
            botField    = isBotUser(reviewer) ? {bot: true} : {},
            interaction = reviewer?.mergeRequestInteraction ?? reviewer?.merge_request_interaction ?? null,
            reviewState = normalizeUpper(interaction?.reviewState),
            isApproved  = interaction?.approved === true || reviewState === 'APPROVED' || approverSet.has(lower);

        if (reviewState === 'REQUESTED_CHANGES' || isApproved) {
            pushOpinion(reviewerKey, reviewState === 'REQUESTED_CHANGES' ? 'CHANGES_REQUESTED' : 'APPROVED', botField, lower);
            continue
        }

        if (reviewState === 'REVIEWED') {
            reviews.push({reviewer: reviewerKey, state: 'COMMENTED', onHead: true, ...botField});
            seenReview.add(lower);
            continue
        }

        // UNREVIEWED, REVIEW_STARTED, UNAPPROVED, or no interaction yet -> review due
        requested.push(reviewerKey)
    }

    // Approvers who approved the MR without being listed as explicit reviewers
    for (const {approver, login, lower} of approverEntries) {
        if (seenOpinion.has(lower)) continue;

        pushOpinion(hostIdentities.byLogin(login) ?? `login:${login}`, 'APPROVED', isBotUser(approver) ? {bot: true} : {}, lower)
    }

    const detailedStatus = normalizeUpper(node.detailedMergeStatus ?? node.detailed_merge_status);

    // Fallback when GitLab marks detailedMergeStatus as REQUESTED_CHANGES without per-reviewer interaction
    if (detailedStatus === 'REQUESTED_CHANGES' && !opinions.some(item => item.state === 'CHANGES_REQUESTED')) {
        pushOpinion('login:reviewer', 'CHANGES_REQUESTED', {})
    }

    const
        uniqueRequested = [...new Set(requested)].sort(),
        hasChangesReq   = opinions.some(item => item.state === 'CHANGES_REQUESTED') || detailedStatus === 'REQUESTED_CHANGES',
        hasApproval     = opinions.some(item => item.state === 'APPROVED'),
        verdict         = hasChangesReq ? 'CHANGES_REQUESTED'
            : (hasApproval && (node.approved !== false && uniqueRequested.length === 0)) ? 'APPROVED'
                : (uniqueRequested.length > 0 || detailedStatus === 'NOT_APPROVED') ? 'REVIEW_REQUIRED'
                    : null,
        requestsComplete = reviewersConn.complete && reviewersResolved,
        opinionsComplete = reviewersConn.complete && approversConn.complete && reviewersResolved && approversResolved;

    return {
        key,
        forge            : 'gitlab',
        ...(origin ? {forgeHost: origin} : {}),
        ...(url ? {url} : {}),
        repo,
        number,
        title,
        head,
        base,
        ci,
        reviewAdmission  : null,
        verdict,
        mergeable,
        mergeState,
        draft,
        // GitLab seats operate inside private/self-hosted project memberships, never GitHub's
        // public-fork outside-commit repair rotation.
        authorAssociation: 'MEMBER',
        bot              : isBotUser(node.author),
        runApproval      : null,
        owner,
        ownerName,
        disclosedFamilies: [],
        requested        : uniqueRequested,
        reviews,
        opinions,
        reviewRecords    : null,
        turns            : [],
        blockedTargets   : [],
        targetsComplete  : !blocked && !(hasApproval && node.approved === false),
        ownerComplete,
        requestsComplete,
        opinionsComplete,
        partial          : !ownerComplete || !requestsComplete || !opinionsComplete
    }
}

/**
 * @summary Normalizes one merged or closed GitLab merge request into the reducer's terminal row,
 * resolving ownership strictly against `(gitlab, forgeHost)`.
 * @param {Object} node GitLab merge-request node.
 * @param {{complete?: Function, forHost?: Function, forge?: String, forgeHost?: String, byName?: Function, byLogin?: Function}|null} identities
 * @param {Object} [options={}]
 * @param {String|null} [options.forgeHost=null]
 * @param {String|null} [options.projectPath=null]
 * @returns {Object|null}
 */
export function normalizeGitLabTerminal(node, identities, {forgeHost = null, projectPath = null} = {}) {
    const
        state  = normalizeUpper(node?.state),
        number = getPositiveInt(node?.iid ?? node?.number),
        repo   = resolveGitLabProjectPath(node, projectPath, MR_PATH_SPEC);

    if (number === null || !repo || (state !== 'MERGED' && state !== 'CLOSED')) return null;

    const
        origin  = normalizeGitLabForgeHost(forgeHost),
        {owner} = ownerOfGitLabMr(node, scopedGitLabIdentities(identities, origin));

    return {
        key : `${origin ? `${origin}|` : 'gitlab:'}${repo}!${number}`,
        repo,
        number,
        head: firstNonEmpty(node.diffHeadSha, node.diffRefs?.headSha, node.diff_refs?.head_sha, node.sha),
        owner,
        state,
        at  : toIsoString(node.mergedAt ?? node.merged_at ?? node.closedAt ?? node.closed_at, null)
    }
}

/**
 * @summary Creates the GitLab open-work producer. Each pulse reads every registered GitLab seat's
 * open and terminal merge requests from its own `forgeHost` using its own PAT, folds the rows
 * through {@link reduceOpenWork}, and records per-seat credential refusals cleanly. Performs zero
 * network I/O and zero persistence writes when no GitLab seats are registered.
 * @param {Object}   options
 * @param {Function} options.readers `() => Promise<Object[]>` from {@link gitlabSeatReaders}.
 * @param {{complete?: Function, forHost?: Function, forge?: String, forgeHost?: String, byName?: Function, byLogin?: Function}|null} [options.identities=null] Host-scoped GitLab identity resolver from {@link gitlabSeatIdentities}; when omitted, derived strictly from `readers` by `(gitlab, forgeHost)`.
 * @param {Function} [options.now] Clock returning a `Date`.
 * @param {{load: Function, save: Function}|null} [options.store=null]
 * @param {Number}   [options.pageBudget=4]
 * @param {Number}   [options.transitionWindow=500]
 * @param {Number}   [options.overlapMs=600000]
 * @returns {{pulse: Function, getState: Function}}
 */
export function createGitLabOpenWorkProducer({
    readers,
    identities       = null,
    now              = () => new Date(),
    store            = null,
    pageBudget       = PAGE_BUDGET,
    transitionWindow = TRANSITION_WINDOW,
    overlapMs        = OVERLAP_MS
}) {
    let state = FRESH, loadFailure = null, running = null;

    const load = () => {
        try {
            const loaded = store?.load?.() ?? null;
            state       = loaded ? {active: true, ...loaded} : FRESH;
            loadFailure = null
        } catch (error) {
            loadFailure = error
        }
    };

    const commit = next => {
        state = {...state, ...next};
        store?.save?.(state);
        return state
    };

    load();

    async function run() {
        const seats = await readers();

        // Zero GitLab seats registered -> zero network I/O and zero store writes (AC-3)
        if (!seats.length) return state = FRESH;

        loadFailure && load();

        if (loadFailure) {
            return state = {
                ...FRESH,
                active: true,
                reason: 'the saved GitLab open-work state could not be read',
                detail: redactReadFailure(loadFailure)
            }
        }

        const
            at             = now().toISOString(),
            unread         = [],
            badHost        = [],
            seatReads      = Object.fromEntries(seats.flatMap(({seat}) => seat && state.seatReads?.[seat] ? [[seat, state.seatReads[seat]]] : [])),
            recordSeatRead = (seat, credentialRefusal = null) => {
                seatReads[seat] = {observedAt: at, credentialRefusal, tokenExpiresAt: null}
            };

        const readSeat = async ({seat, login, forgeHost, projects, query}) => {
            if (!forgeHost) {
                const reason = `GitLab seat ${seat} has no valid https forgeHost`;

                badHost.push(seat);
                recordSeatRead(seat, credentialRefusalOf({
                    surface: 'forge',
                    cause  : 'indeterminate',
                    verdict: 'refused',
                    status : null,
                    reason
                }, 'forge'));
                return {seat, login, failure: reason, refused: true}
            }

            if (!query) {
                unread.push(seat);
                return null
            }

            const
                mark      = state.readers?.[seatKey(forgeHost, login)] ?? {watermark: state.watermark ?? null},
                since     = state.snapshot && mark.watermark ? mark.watermark : null,
                pushItems = (target, nodes, projectPath) => {
                    for (const node of nodes) target.push({node, forgeHost, projectPath})
                };

            try {
                const
                    openItems     = [],
                    terminalItems = [];
                let authoredComplete = true,
                    heldComplete     = true,
                    terminalComplete = true;

                if (projects.length > 0) {
                    for (const projectPath of projects) {
                        const
                            openMissing = `GitLab project '${projectPath}' answered without mergeRequests list`,
                            readProject = (doc, extra, missingError = openMissing) => paginateGitLabConnection({
                                query,
                                doc,
                                variables: {fullPath: projectPath, ...extra},
                                select   : data => data?.project?.mergeRequests,
                                pageBudget,
                                missingError
                            }),
                            authored    = await readProject(LIST_PROJECT_OPEN_WORK_MRS, {authorUsername: login}),
                            held        = await readProject(LIST_PROJECT_OPEN_WORK_MRS, {reviewerUsername: login});

                        authoredComplete &&= authored.complete;
                        heldComplete     &&= held.complete;
                        pushItems(openItems, [...authored.nodes, ...held.nodes], projectPath);

                        if (since) {
                            const ended = await readProject(
                                LIST_PROJECT_TERMINAL_MRS,
                                {authorUsername: login, updatedAfter: since},
                                `GitLab project '${projectPath}' answered without terminal mergeRequests list`
                            );
                            terminalComplete &&= ended.complete;
                            pushItems(terminalItems, ended.nodes, projectPath)
                        }
                    }
                } else {
                    const userOpen = await paginateUserOpenMrs({query, pageBudget});

                    authoredComplete = userOpen.authoredComplete;
                    heldComplete     = userOpen.heldComplete;
                    pushItems(openItems, userOpen.nodes, null);

                    if (since) {
                        const ended = await paginateGitLabConnection({
                            query,
                            doc         : LIST_USER_TERMINAL_MRS,
                            variables   : {updatedAfter: since},
                            select      : data => data?.currentUser?.authoredMergeRequests,
                            pageBudget,
                            missingError: 'GitLab currentUser answered without terminal mergeRequests list'
                        });
                        terminalComplete = ended.complete;
                        pushItems(terminalItems, ended.nodes, null)
                    }
                }

                recordSeatRead(seat);

                return {
                    seat,
                    login,
                    forgeHost,
                    mark,
                    since,
                    openItems,
                    terminalItems,
                    authoredComplete,
                    heldComplete,
                    complete: authoredComplete && heldComplete,
                    terminalComplete
                }
            } catch (error) {
                const failure = redactReadFailure(error) ?? 'the GitLab read failed without a message';

                recordSeatRead(seat, classifySeatReadFailure(error, failure));

                return {
                    seat,
                    login,
                    forgeHost,
                    failure,
                    refused: error?.status === 401 || error?.status === 403
                }
            }
        };

        const
            reads    = (await Promise.all(seats.map(readSeat))).filter(Boolean),
            answered = reads.filter(read => !read.failure),
            failed   = reads.filter(read => read.failure);

        if (!answered.length) {
            return commit({
                active  : true,
                coverage: state.snapshot ? 'stale' : 'unavailable',
                reason  : unreadReason(unread, failed, badHost) ?? 'no GitLab seat could be read',
                detail  : failed[0]?.failure ?? null,
                seatReads
            })
        }

        const
            resolvedIdentities       = identities ?? gitlabSeatIdentities(() => seats.map(seat => ({
                id            : seat.id,
                githubUsername: seat.login,
                forge         : 'gitlab',
                forgeHost     : seat.forgeHost
            }))),
            benched                  = new Set(seats.filter(seat => seat.benched).map(seat => seat.seat)),
            owes                     = seat => !benched.has(seat),
            hasComplete              = (seat, field) => answered.some(read => read.seat === seat.seat && read.forgeHost === seat.forgeHost && read[field]),
            allOk                    = field => !failed.some(read => owes(read.seat)) && answered.every(read => !owes(read.seat) || read[field]),
            seatLogins               = [...new Set(seats.map(seat => seat.login).filter(Boolean))],
            authoredLogins           = [...new Set(answered.filter(read => read.authoredComplete).map(read => read.login).filter(Boolean))],
            missedReviewers          = [...new Set(seats
                .filter(seat => !hasComplete(seat, 'heldComplete'))
                .flatMap(seat => [seat.seat, seat.login && scopedGitLabIdentities(resolvedIdentities, seat.forgeHost).byLogin(seat.login), seat.login && `login:${seat.login}`])
                .filter(Boolean))],
            terminalIncompleteLogins = [...new Set(seats
                .filter(seat => !hasComplete(seat, 'terminalComplete'))
                .map(seat => seat.login)
                .filter(Boolean))],
            missed                   = [...unread, ...reads.filter(read => read.failure || !read.complete || !read.terminalComplete).map(read => read.seat)]
                .filter(seat => !owes(seat)),
            searches                 = {
                seatLogins,
                authoredLogins,
                outsideComplete: true,
                missedReviewers,
                ...(terminalIncompleteLogins.length ? {terminalIncompleteLogins} : {})
            },
            byKey                    = rows => [...new Map(rows.map(row => [row.key, row])).values()],
            normalizeAll             = (field, fn) => byKey(answered.flatMap(read =>
                read[field].map(({node, forgeHost, projectPath}) => fn(node, resolvedIdentities, {forgeHost, projectPath})).filter(Boolean)
            )),
            rows                     = normalizeAll('openItems', normalizeGitLabMergeRequest),
            terminal                 = {
                rows    : normalizeAll('terminalItems', normalizeGitLabTerminal),
                complete: allOk('terminalComplete')
            },
            complete                 = !unread.some(owes) && allOk('complete'),
            marks                    = Object.fromEntries(seats.flatMap(({forgeHost, login}) => {
                if (!forgeHost || !login) return [];
                const
                    key  = seatKey(forgeHost, login),
                    mark = state.readers?.[key] ?? (state.watermark ? {watermark: state.watermark} : null);

                return mark ? [[key, mark]] : []
            }));

        for (const {forgeHost, login, mark, since, terminalComplete} of answered) {
            const
                key     = seatKey(forgeHost, login),
                reached = new Date(Date.parse(at) - overlapMs).toISOString();

            marks[key] = {
                watermark: since
                    ? (terminalComplete && reached > mark.watermark ? reached : mark.watermark)
                    : reached
            }
        }

        const
            watermark = Object.values(marks).map(mark => mark.watermark).filter(Boolean).sort()[0] ?? null,
            next      = reduceOpenWork({
                previous  : state.snapshot,
                observed  : {rows, complete, missed, searches},
                terminal,
                closeout  : null,
                since     : state.watermark ?? null,
                id        : at,
                identities: resolvedIdentities
            }),
            coverage  = complete && !rows.some(row => row.partial) && terminal.complete ? 'complete' : 'partial';

        return commit({
            active  : true,
            snapshot: {
                rows    : next.rows,
                closed  : next.closed,
                complete: next.complete,
                missed  : next.missed,
                ...(next.searches ? {searches: next.searches} : {})
            },
            observedAt : at,
            coverage,
            readers    : marks,
            seatReads,
            watermark,
            reason     : unreadReason(unread.filter(owes), failed.filter(read => owes(read.seat)), badHost.filter(owes)),
            detail     : failed[0]?.failure ?? null,
            transitions: [...state.transitions, ...next.transitions].slice(-transitionWindow)
        })
    }

    return {
        /**
         * @summary One single-flight GitLab open-work pulse.
         * @returns {Promise<Object>}
         */
        pulse   : () => running ??= run().finally(() => { running = null }),
        getState: () => state
    }
}

/**
 * @summary Follows forward GraphQL cursors up to `pageBudget` pages, returning all non-null nodes
 * and `complete: true` only when GitLab reports `pageInfo.hasNextPage === false`.
 * @param {Object}   options
 * @param {Function} options.query        `(doc, variables) => Promise<Object>`
 * @param {String}   options.doc          GraphQL query document.
 * @param {Object}   [options.variables={}] Base GraphQL variables (`first` and `after` are merged).
 * @param {Function} options.select       `(data) => {nodes, pageInfo}|null`
 * @param {Number}   options.pageBudget   Maximum pages to fetch before truncating with `complete: false`.
 * @param {String}   options.missingError Error message thrown when the connection is absent or malformed.
 * @returns {Promise<{nodes: Object[], complete: Boolean}>}
 */
export async function paginateGitLabConnection({query, doc, variables = {}, select, pageBudget, missingError}) {
    const nodes  = [];
    let   cursor = null;

    for (let page = 0; page < pageBudget; page++) {
        const conn = select(await query(doc, {...variables, first: PAGE_SIZE, after: cursor}));

        if (!conn || !Array.isArray(conn.nodes)) {
            throw new Error(missingError)
        }

        nodes.push(...conn.nodes.filter(Boolean));

        if (!conn.pageInfo?.hasNextPage) {
            return {nodes, complete: true}
        }

        cursor = conn.pageInfo.endCursor ?? null;
        if (!cursor) return {nodes, complete: false}
    }

    return {nodes, complete: false}
}

async function paginateUserOpenMrs({query, pageBudget}) {
    const
        nodes    = [],
        authored = {cursor: null, done: false},
        review   = {cursor: null, done: false},
        advance  = (state, conn) => {
            if (state.done) return true;

            nodes.push(...conn.nodes.filter(Boolean));
            state.done   = !conn.pageInfo?.hasNextPage;
            state.cursor = state.done ? null : (conn.pageInfo?.endCursor ?? null);

            return state.done || Boolean(state.cursor)
        };

    for (let page = 0; page < pageBudget; page++) {
        const
            data = await query(LIST_USER_OPEN_WORK_MRS, {first: PAGE_SIZE, authoredAfter: authored.cursor, reviewAfter: review.cursor}),
            user = data?.currentUser;

        if (!user || !Array.isArray(user.authoredMergeRequests?.nodes) || !Array.isArray(user.reviewRequestedMergeRequests?.nodes)) {
            throw new Error('GitLab currentUser answered without merge request lists')
        }

        if (!advance(authored, user.authoredMergeRequests) || !advance(review, user.reviewRequestedMergeRequests)) break;
        if (authored.done && review.done) return {nodes, authoredComplete: true, heldComplete: true}
    }

    return {nodes, authoredComplete: authored.done, heldComplete: review.done}
}

async function benchedIdentities(readPresence) {
    try {
        const {agents} = await readPresence?.() ?? {};

        return new Set(asArray(agents)
            .filter(row => (row?.signals?.participationStatus ?? row?.participationStatus) === 'operator_benched')
            .map(row => row.identity))
    } catch {
        return new Set()
    }
}

function classifySeatReadFailure(error, reason) {
    if (error?.credentialRefusal && typeof error.credentialRefusal === 'object') {
        return error.credentialRefusal.reason === reason && Object.isFrozen(error.credentialRefusal)
            ? error.credentialRefusal
            : Object.freeze({...error.credentialRefusal, reason})
    }

    const
        status     = Number.isInteger(error?.status) ? error.status : null,
        httpError  = status !== null && status >= 400,
        classified = httpError
            ? classifyHttpCredentialRefusal({
                status,
                headers: error?.headers ?? null,
                body   : error?.body ?? {message: typeof error?.message === 'string' ? error.message : ''},
                verdict: error?.verdict ?? null
            })
            : {cause: 'transport-unavailable', verdict: 'unanswered', status};

    return credentialRefusalOf({
        surface: 'forge',
        cause  : httpError ? (error?.cause ?? classified.cause) : classified.cause,
        verdict: classified.verdict,
        status : classified.status,
        reason
    }, 'forge')
}

function unreadReason(unread, failed = [], badHost = []) {
    const
        parts   = [],
        each    = list => list.length > 1 ? 'each' : 'it',
        refused = failed.filter(read => read.refused && !badHost.includes(read.seat)).map(read => read.seat),
        retried = failed.filter(read => !read.refused).map(read => read.seat);

    badHost.length && parts.push(`${badHost.join(', ')} ${badHost.length > 1 ? 'have' : 'has'} no valid https GitLab forgeHost`);
    unread.length  && parts.push(`${unread.join(', ')} ${unread.length > 1 ? 'have' : 'has'} no readable GitLab PAT: connect again with a current token for ${each(unread)}`);
    refused.length && parts.push(`GitLab refused the PAT of ${refused.join(', ')}: connect again with a current token for ${each(refused)}`);
    retried.length && parts.push(`the GitLab read failed for ${retried.join(', ')}: the next pulse reads again`);

    return parts.length ? parts.join('; ') : null
}

function scopedGitLabIdentities(identities, forgeHost) {
    const origin = normalizeGitLabForgeHost(forgeHost);

    if (!origin || !identities) return EMPTY_HOST_IDENTITIES;
    if (typeof identities.forHost === 'function') return identities.forHost(origin) ?? EMPTY_HOST_IDENTITIES;
    if (identities.forge === 'gitlab' && normalizeGitLabForgeHost(identities.forgeHost) === origin) return identities;

    return EMPTY_HOST_IDENTITIES
}

function ownerOfGitLabMr(node, hostIdentities) {
    const
        login = getUsername(node?.author),
        seat  = !isBotUser(node?.author) && login ? hostIdentities.byLogin(login) : null;

    if (!seat) return {owner: {kind: 'outside', seat: null, login}, ownerName: null, ownerComplete: true};

    const
        rawLine = AUTHOR_LINE.exec(node.description ?? node.body ?? '')?.[1]?.trim() ?? null,
        name    = rawLine ? unwrapName(rawLine) : null;

    if (name) {
        const attributed = name.startsWith('@') ? hostIdentities.byLogin(name.slice(1)) : hostIdentities.byName(name, login);

        if (attributed) return {owner: {kind: 'seat', seat: attributed, login}, ownerName: rawLine, ownerComplete: true};
        if (!name.startsWith('@') && hostIdentities.complete?.() === false) {
            return {owner: {kind: 'seat', seat, login}, ownerName: rawLine, ownerComplete: false}
        }
    }

    return {owner: {kind: 'seat', seat, login}, ownerName: rawLine, ownerComplete: true}
}

function isBotUser(user) {
    return Boolean(user?.bot === true || user?.__typename === 'Bot')
}

function unwrapName(name) {
    while (name.length > 1 && name[0] === name.at(-1) && NAME_WRAPPERS.includes(name[0])) {
        name = name.slice(1, -1).trim()
    }

    return name
}

function mergeabilityOf(node) {
    const
        detailed = normalizeUpper(node?.detailedMergeStatus ?? node?.detailed_merge_status),
        status   = normalizeUpper(node?.mergeStatusEnum ?? node?.merge_status),
        conflict = node?.conflicts === true || node?.has_conflicts === true;

    if (conflict || CONFLICT_STATUSES.has(detailed) || CONFLICT_STATUSES.has(status)) {
        return {mergeable: 'CONFLICTING', mergeState: 'DIRTY', blocked: false}
    }

    if (UNKNOWN_STATUSES.has(detailed) || UNKNOWN_STATUSES.has(status)) {
        return {mergeable: 'UNKNOWN', mergeState: 'UNKNOWN', blocked: false}
    }

    const
        blocked  = detailed === 'BLOCKED_STATUS',
        canMerge = node?.conflicts === false || node?.has_conflicts === false || node?.mergeable === true
            || detailed === 'MERGEABLE' || status === 'CAN_BE_MERGED'
            || NON_CLEAN_STATUSES.has(detailed) || detailed === 'NOT_APPROVED';

    if (canMerge) {
        const mergeState = blocked || detailed === 'DISCUSSIONS_NOT_RESOLVED' || detailed === 'CI_MUST_PASS' || detailed === 'CI_STILL_RUNNING'
            ? 'BLOCKED'
            : 'CLEAN';

        return {mergeable: 'MERGEABLE', mergeState, blocked}
    }

    return {mergeable: null, mergeState: null, blocked: false}
}

function connectionOf(value) {
    if (Array.isArray(value)) return {nodes: value, complete: true};
    if (value && Array.isArray(value.nodes)) return {nodes: value.nodes, complete: value.pageInfo?.hasNextPage !== true};

    return {nodes: [], complete: true}
}

/**
 * @summary Resolves a GitLab project full path from explicit node fields, a fallback slug,
 * a GitLab reference (`<path><sigil><iid>`), or a `webUrl` (`/<path>/-/<segment>/<iid>`).
 * @param {Object|null} node     GitLab merge-request or issue node.
 * @param {String|null} fallback Fallback project full path.
 * @param {Object}      options
 * @param {'!'|'#'}     options.sigil   Reference separator (`'!'` for MRs, `'#'` for issues).
 * @param {String}      options.segment URL path segment (`'merge_requests'` or `'issues'`).
 * @returns {String|null}
 */
export function resolveGitLabProjectPath(node, fallback, {sigil, segment}) {
    for (const candidate of [node?.project?.fullPath, node?.projectPath, node?.repoSlug, node?.fullPath, fallback]) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim().replace(/^\/+|\/+$/g, '')
        }
    }

    const refPattern = new RegExp(`^(.+)${escapeRegExp(sigil)}\\d+$`);

    for (const ref of [node?.reference, node?.references?.full]) {
        const match = typeof ref === 'string' ? refPattern.exec(ref.trim()) : null;

        if (match?.[1]) return match[1].trim().replace(/^\/+|\/+$/g, '')
    }

    const webUrl = node?.webUrl ?? node?.web_url;

    if (typeof webUrl === 'string' && webUrl.trim()) {
        try {
            const match = new RegExp(`^\\/(.+?)(?:\\/-)?\\/${escapeRegExp(segment)}\\/\\d+`).exec(new URL(webUrl.trim()).pathname);

            if (match?.[1]) return match[1]
        } catch {}
    }

    return null
}

/**
 * @summary Extracts a trimmed GitLab username without a leading `@` from a string or user object.
 * @param {*} value Raw username string or GitLab user object (`username`, `login`, or `name`).
 * @returns {String|null}
 */
export function getUsername(value) {
    if (!value) return null;

    const raw = typeof value === 'string' ? value : (value.username ?? value.login ?? value.name ?? null);

    return typeof raw === 'string' ? (raw.trim().replace(/^@/, '') || null) : null
}

/**
 * @summary Parses a positive integer identifier (such as a GitLab `iid`), or returns `null`.
 * @param {*} value
 * @returns {Number|null}
 */
export function getPositiveInt(value) {
    const number = Number(value);

    return Number.isInteger(number) && number > 0 ? number : null
}

function firstNonEmpty(...values) {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) return value.trim()
    }

    return null
}

/**
 * @summary Trims and uppercases a non-empty string enum value, or returns `null`.
 * @param {*} value
 * @returns {String|null}
 */
export function normalizeUpper(value) {
    return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : null
}

/**
 * @summary Coerces a date, timestamp, or ISO string into an ISO-8601 string, falling back to
 * `fallback` (or returning `null` when `fallback` is `null`).
 * @param {*}                       value
 * @param {Date|String|Number|null} [fallback=new Date()]
 * @returns {String|null}
 */
export function toIsoString(value, fallback = new Date()) {
    const date = value instanceof Date
        ? value
        : (typeof value === 'number' || (typeof value === 'string' && value.trim()) ? new Date(value) : new Date(NaN));

    if (!Number.isNaN(date.getTime())) return date.toISOString();

    return fallback === null ? null : (fallback instanceof Date ? fallback : new Date(fallback)).toISOString()
}

/**
 * @summary Collapses, redacts credentials from, and bounds a GitLab error reason to 200 characters.
 * @param {*} error Error instance or reason string.
 * @returns {String}
 */
export function normalizeReason(error) {
    const raw = String(error?.message ?? error ?? 'source unavailable').replace(/\s+/g, ' ').trim();

    return redactCredentials(raw).slice(0, REASON_MAX)
}

/**
 * @summary Returns `value` when it is an array, or an empty array otherwise.
 * @param {*} value
 * @returns {Array}
 */
export function asArray(value) {
    return Array.isArray(value) ? value : []
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function bareLogin(value) {
    return typeof value === 'string' ? value.trim().replace(/^@+/, '') : ''
}

function seatKey(forgeHost, login) {
    return `${forgeHost}\0${login.toLowerCase()}`
}

export default createGitLabOpenWorkProducer;
