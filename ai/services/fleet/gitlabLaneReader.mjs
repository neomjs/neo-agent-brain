import {FLEET_COCKPIT_SOURCES}                                                    from '../../../src/fleet/contract/cockpit.mjs';
import {LIST_ASSIGNED_LANE_ISSUES, LIST_PROJECT_ISSUE_NOTES, LIST_PROJECT_LANE_ISSUES} from '../gitlab-workflow/queries/issueQueries.mjs';
import {LANE_CLAIM_PATTERN}                                                        from './fleetPrLaneActivityAdapter.mjs';
import {isOnInstance}                                                              from './provisionAgentRepo.mjs';
import {redactCredentials}                                                         from './redactCredentials.mjs';

/**
 * @module ai/services/fleet/gitlabLaneReader
 * @summary Reads open GitLab issue assignments and `[lane-claim]` notes for registered GitLab seats
 * from each seat's own `forgeHost` and PAT, mapping them onto the Fleet cockpit lane-fact contract.
 */

export const DEFAULT_GITLAB_LANE_TIMEOUT_MS        = 15000;
export const DEFAULT_GITLAB_LANE_ISSUE_LIMIT       = 50;
export const DEFAULT_GITLAB_LANE_NOTE_LIMIT        = 50;
export const DEFAULT_GITLAB_LANE_MAX_ISSUE_PAGES   = 5;
export const DEFAULT_GITLAB_LANE_MAX_NOTE_PAGES    = 5;
export const DEFAULT_GITLAB_LANE_MAX_NOTE_REQUESTS = 20;

const REASON_MAX = 200;

/**
 * @summary Normalizes a GitLab seat's `forgeHost` to its bare `https` origin, or `null` if invalid.
 * Never falls back to `gitlab.com`.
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
 * @summary Collects deduplicated GitLab project paths from a seat's working and additional repos
 * that reside on the seat's own `forgeHost`.
 * @param {Object} seat
 * @returns {String[]}
 */
export function gitlabProjectsOf(seat) {
    const origin = normalizeGitLabForgeHost(seat?.forgeHost);

    if (!origin) return [];

    const
        instance = new URL(origin),
        slugs    = new Set();

    for (const repo of [seat?.metadata?.repo, ...(Array.isArray(seat?.metadata?.repos) ? seat.metadata.repos : [])]) {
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
 * @summary Maps GitLab issue payloads (GraphQL or REST shaped) into forge-neutral lane facts with
 * `forge: 'gitlab'` and `gitlab-workflow:*` sources. Closed issues and system notes are ignored.
 * @param {Object[]} [issues=[]]
 * @param {Object}   [options={}]
 * @param {Date|String} [options.capturedAt] Fallback timestamp.
 * @param {String|null} [options.forgeHost=null] Seat's normalized `https` GitLab origin.
 * @param {String|null} [options.projectPath=null] Fallback project full path.
 * @returns {{assignments: Object[], claims: Object[]}}
 */
export function createGitLabIssueLaneFacts(issues = [], {capturedAt = new Date(), forgeHost = null, projectPath = null} = {}) {
    const
        origin      = normalizeGitLabForgeHost(forgeHost),
        claims      = new Map(),
        assignments = new Map(),
        keepNewest  = (facts, fact) => {
            const key   = `${fact.forgeHost ?? ''}\0${fact.agentId.toLowerCase()}`,
                  known = facts.get(key);

            if (!known || Date.parse(fact.occurredAt) > Date.parse(known.occurredAt)) {
                facts.set(key, fact)
            }
        };

    for (const issue of asArray(issues).filter(Boolean)) {
        const iid = getPositiveInt(issue.iid ?? issue.number);

        if (iid === null || !isOpenState(issue.state)) continue;

        const
            slug      = resolveProjectPath(issue, projectPath),
            title     = typeof issue.title === 'string' && issue.title.trim() ? issue.title.trim() : null,
            ref       = `${slug ?? ''}#${iid}`,
            line      = title ? `${ref} ${title}` : ref,
            updatedAt = toIsoString(issue.updatedAt ?? issue.updated_at ?? issue.createdAt ?? issue.created_at, capturedAt),
            hostField = origin ? {forgeHost: origin} : {};

        for (const note of extractNotes(issue)) {
            if (!note || note.system === true) continue;

            const author = getUsername(note.author ?? note.user),
                  body   = typeof note.body === 'string' ? note.body : '';

            if (!author || !LANE_CLAIM_PATTERN.test(body)) continue;

            keepNewest(claims, {
                agentId   : author,
                forge     : 'gitlab',
                ...hostField,
                issue     : ref,
                line,
                occurredAt: toIsoString(note.createdAt ?? note.created_at, updatedAt),
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane
            })
        }

        for (const assignee of extractAssignees(issue)) {
            keepNewest(assignments, {
                agentId   : assignee,
                forge     : 'gitlab',
                ...hostField,
                issue     : ref,
                line,
                occurredAt: updatedAt,
                source    : FLEET_COCKPIT_SOURCES.gitlabIssue
            })
        }
    }

    return {assignments: [...assignments.values()], claims: [...claims.values()]}
}

/**
 * @summary Builds one authenticated GitLab GraphQL query function bound to a seat's `forgeHost` and PAT.
 * @param {Object}   options
 * @param {String}   options.forgeHost Bare `https` origin of the seat's GitLab instance.
 * @param {String}   options.token     Seat's GitLab PAT.
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {Number}   [options.timeoutMs=DEFAULT_GITLAB_LANE_TIMEOUT_MS]
 * @returns {Function} `(query, variables) => Promise<Object>`
 */
export function createGitLabGraphqlQuery({forgeHost, token, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_GITLAB_LANE_TIMEOUT_MS}) {
    const origin = normalizeGitLabForgeHost(forgeHost);

    return async (query, variables = {}) => {
        if (!origin) throw new Error("missing or invalid GitLab 'forgeHost'");
        if (typeof token !== 'string' || !token.trim()) throw new Error('no GitLab PAT for this read');

        const
            response = await fetchImpl(`${origin}/api/graphql`, {
                method  : 'POST',
                headers : {Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json'},
                body    : JSON.stringify({query, variables}),
                redirect: 'error',
                signal  : AbortSignal.timeout(timeoutMs)
            }),
            payload  = await response.json().catch(() => null);

        if (!response.ok || payload?.errors?.length || !payload?.data) {
            const detail = payload?.errors?.[0]?.message
                ?? (typeof payload?.message === 'string' && payload.message.trim() ? payload.message.trim() : null)
                ?? (response.statusText || 'no data');

            throw Object.assign(
                new Error(normalizeReason(`GitLab GraphQL answered ${response.status}: ${detail}`)),
                {status: response.status}
            )
        }

        return payload.data
    }
}

/**
 * @summary Builds the injectable GitLab lane reader consumed by `fleetActivityComposer`.
 * Reads every registered GitLab seat from its own `forgeHost` using its own PAT, following issue
 * and note cursors within explicit bounds and degrading whenever a bound or malformed collection
 * prevents complete coverage. Returns `null` when no GitLab seats are registered (zero network I/O
 * on GitHub-only fleets).
 * @param {Object}   options
 * @param {Function} options.listDefinitions   `() => Object[]` registry definitions.
 * @param {Function} options.resolveCredential `(agentId) => String|null` seat PAT resolver.
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {Function} [options.createQuery]     `({forgeHost, token}) => query` transport seam.
 * @param {Number}   [options.timeoutMs=DEFAULT_GITLAB_LANE_TIMEOUT_MS]
 * @param {Number}   [options.issueLimit=DEFAULT_GITLAB_LANE_ISSUE_LIMIT]
 * @param {Number}   [options.noteLimit=DEFAULT_GITLAB_LANE_NOTE_LIMIT]
 * @param {Number}   [options.maxIssuePages=DEFAULT_GITLAB_LANE_MAX_ISSUE_PAGES]
 * @param {Number}   [options.maxNotePages=DEFAULT_GITLAB_LANE_MAX_NOTE_PAGES]
 * @param {Number}   [options.maxNoteRequests=DEFAULT_GITLAB_LANE_MAX_NOTE_REQUESTS]
 * @param {Function} [options.now]             `() => epoch ms`.
 * @returns {Function} `() => Promise<{capability, claims, assignments, seats}|null>`
 */
export function createGitLabLaneReader({
    listDefinitions,
    resolveCredential,
    fetchImpl       = globalThis.fetch,
    createQuery     = ({forgeHost, token}) => createGitLabGraphqlQuery({forgeHost, token, fetchImpl, timeoutMs}),
    timeoutMs       = DEFAULT_GITLAB_LANE_TIMEOUT_MS,
    issueLimit      = DEFAULT_GITLAB_LANE_ISSUE_LIMIT,
    noteLimit       = DEFAULT_GITLAB_LANE_NOTE_LIMIT,
    maxIssuePages   = DEFAULT_GITLAB_LANE_MAX_ISSUE_PAGES,
    maxNotePages    = DEFAULT_GITLAB_LANE_MAX_NOTE_PAGES,
    maxNoteRequests = DEFAULT_GITLAB_LANE_MAX_NOTE_REQUESTS,
    now             = () => Date.now()
} = {}) {
    if (typeof listDefinitions !== 'function' || typeof resolveCredential !== 'function') {
        throw new TypeError('[gitlabLaneReader] listDefinitions and resolveCredential must be injected')
    }

    assertPositiveInt(issueLimit,    'issueLimit');
    assertPositiveInt(noteLimit,     'noteLimit');
    assertPositiveInt(maxIssuePages, 'maxIssuePages');
    assertPositiveInt(maxNotePages,  'maxNotePages');
    assertNonNegativeInt(maxNoteRequests, 'maxNoteRequests');

    return async () => {
        const gitlabSeats = asArray(listDefinitions()).filter(seat => seat?.forge === 'gitlab');

        if (gitlabSeats.length === 0) {
            return null
        }

        const
            capturedAt     = new Date(now()).toISOString(),
            inFlight       = new Map(),
            seats          = {},
            allClaims      = new Map(),
            allAssignments = new Map(),
            failures       = [],
            runQuery       = (cacheKey, exec) => {
                if (!inFlight.has(cacheKey)) {
                    inFlight.set(cacheKey, Promise.resolve().then(exec))
                }
                return inFlight.get(cacheKey)
            },
            keepNewest     = (map, fact) => {
                const key   = `${fact.forgeHost ?? ''}\0${fact.agentId}`,
                      known = map.get(key);

                if (!known || Date.parse(fact.occurredAt) > Date.parse(known.occurredAt)) {
                    map.set(key, fact)
                }
            };

        const results = await Promise.all(gitlabSeats.map(async seat => {
            const
                seatId    = seat.id,
                login     = getUsername(seat.githubUsername),
                forgeHost = normalizeGitLabForgeHost(seat.forgeHost),
                token     = typeof seatId === 'string' && seatId ? resolveCredential(seatId) : null;

            if (!login) {
                return {seatId, state: 'degraded', reason: 'no GitLab login configured for this seat', claims: [], assignments: []}
            }
            if (!forgeHost) {
                return {seatId, state: 'degraded', reason: "missing or invalid GitLab 'forgeHost'", claims: [], assignments: []}
            }
            if (typeof token !== 'string' || !token.trim()) {
                return {seatId, state: 'degraded', reason: 'no GitLab PAT stored for this seat', claims: [], assignments: []}
            }

            const
                cleanToken   = token.trim(),
                query        = createQuery({forgeHost, token: cleanToken}),
                projects     = gitlabProjectsOf({...seat, forgeHost}),
                seatIssues   = [],
                seatFailures = [];

            if (projects.length > 0) {
                const projectOutcomes = await Promise.all(projects.map(projectPath =>
                    runQuery(`project\0${forgeHost}\0${cleanToken}\0${projectPath}`, () =>
                        readPaginatedIssues({
                            label            : projectPath,
                            fetchPage        : after => query(LIST_PROJECT_LANE_ISSUES, {
                                fullPath  : projectPath,
                                first     : issueLimit,
                                after,
                                notesLimit: noteLimit
                            }),
                            extractConnection: data => {
                                if (!isRecord(data)) {
                                    return {error: `${projectPath}: malformed GraphQL response`}
                                }
                                if (!isRecord(data.project)) {
                                    return {error: `${projectPath}: project not found or unreadable`}
                                }

                                const resolvedPath = typeof data.project.fullPath === 'string' && data.project.fullPath.trim()
                                    ? data.project.fullPath.trim()
                                    : projectPath;

                                return {connection: data.project.issues, fallbackProjectPath: resolvedPath}
                            },
                            forgeHost,
                            cleanToken,
                            query,
                            runQuery,
                            noteLimit,
                            maxIssuePages,
                            maxNotePages,
                            maxNoteRequests
                        })
                    )
                ));

                for (const outcome of projectOutcomes) {
                    seatIssues.push(...outcome.issues);
                    seatFailures.push(...outcome.failures)
                }
            } else {
                const outcome = await runQuery(`assigned\0${forgeHost}\0${cleanToken}\0${login.toLowerCase()}`, () =>
                    readPaginatedIssues({
                        label            : null,
                        fetchPage        : after => query(LIST_ASSIGNED_LANE_ISSUES, {
                            assigneeUsernames: [login],
                            first            : issueLimit,
                            after,
                            notesLimit       : noteLimit
                        }),
                        extractConnection: data => {
                            if (!isRecord(data)) {
                                return {error: 'malformed GraphQL response'}
                            }
                            return {connection: data.issues, fallbackProjectPath: null}
                        },
                        forgeHost,
                        cleanToken,
                        query,
                        runQuery,
                        noteLimit,
                        maxIssuePages,
                        maxNotePages,
                        maxNoteRequests
                    })
                );

                seatIssues.push(...outcome.issues);
                seatFailures.push(...outcome.failures)
            }

            const
                uniqueFailures = [...new Set(seatFailures)],
                facts          = createGitLabIssueLaneFacts(seatIssues, {capturedAt, forgeHost}),
                loginLower     = login.toLowerCase(),
                forSeat        = list => list
                    .filter(fact => fact.agentId.toLowerCase() === loginLower)
                    .map(fact => ({...fact, agentId: login}));

            return {
                seatId,
                state      : uniqueFailures.length > 0 ? 'degraded' : 'wired',
                reason     : uniqueFailures.length > 0 ? normalizeReason(uniqueFailures.join(' · ')) : null,
                claims     : forSeat(facts.claims),
                assignments: forSeat(facts.assignments)
            }
        }));

        for (const result of results) {
            if (typeof result.seatId === 'string' && result.seatId) {
                seats[result.seatId] = {
                    source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
                    state     : result.state,
                    confidence: result.state === 'wired' ? 'observed' : 'none',
                    reason    : result.reason,
                    capturedAt
                }
            }

            if (result.state !== 'wired') {
                failures.push(`${result.seatId ?? 'gitlab-seat'}: ${result.reason ?? 'degraded'}`)
            }

            for (const claim of result.claims)           keepNewest(allClaims, claim);
            for (const assignment of result.assignments) keepNewest(allAssignments, assignment)
        }

        return {
            capability: {
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
                state     : failures.length > 0 ? 'degraded' : 'wired',
                confidence: failures.length > 0 ? 'none' : 'observed',
                reason    : failures.length > 0 ? normalizeReason(failures.join('; ')) : null,
                capturedAt
            },
            claims     : [...allClaims.values()],
            assignments: [...allAssignments.values()],
            seats
        }
    }
}

/**
 * @summary Follows forward issue cursors up to `maxIssuePages`, validates every GraphQL connection
 * and entry, and hydrates backward note pages on open issues within explicit bounds.
 * @param {Object} options
 * @returns {Promise<{issues: Object[], failures: String[]}>}
 * @private
 */
async function readPaginatedIssues({
    label,
    fetchPage,
    extractConnection,
    forgeHost,
    cleanToken,
    query,
    runQuery,
    noteLimit,
    maxIssuePages,
    maxNotePages,
    maxNoteRequests
}) {
    const
        issues      = [],
        failures    = [],
        seenCursors = new Set(),
        noteBudget  = {used: 0},
        prefix      = message => (label ? `${label}: ${message}` : message);

    let after = null,
        pages = 0;

    while (true) {
        let data;

        try {
            data = await fetchPage(after)
        } catch (error) {
            failures.push(prefix(normalizeReason(error)));
            break
        }

        const extracted = extractConnection(data);

        if (extracted.error) {
            failures.push(extracted.error);
            break
        }

        const {connection, fallbackProjectPath} = extracted;

        if (!isRecord(connection)) {
            failures.push(prefix('missing or malformed issues connection'));
            break
        }

        if (!Array.isArray(connection.nodes)) {
            failures.push(prefix('missing or malformed issues list'));
            break
        }

        const pageIssues = [];

        if (collectValidObjects(connection.nodes, pageIssues)) {
            failures.push(prefix('malformed issue entry in issues list'))
        }

        for (const rawIssue of pageIssues) {
            const
                issue    = fallbackProjectPath
                    ? {...rawIssue, projectPath: rawIssue.projectPath ?? fallbackProjectPath}
                    : {...rawIssue},
                hydrated = await hydrateIssueCollections(issue, {
                    fallbackProjectPath,
                    forgeHost,
                    cleanToken,
                    query,
                    runQuery,
                    noteLimit,
                    maxNotePages,
                    maxNoteRequests,
                    noteBudget
                });

            issues.push(hydrated.issue);
            if (hydrated.failures.length > 0) {
                failures.push(...hydrated.failures)
            }
        }

        pages++;

        const pageInfo = connection.pageInfo;

        if (!isRecord(pageInfo) || typeof pageInfo.hasNextPage !== 'boolean') {
            failures.push(prefix('missing or malformed issues pageInfo'));
            break
        }

        if (!pageInfo.hasNextPage) {
            break
        }

        const nextCursor = nonEmptyString(pageInfo.endCursor);

        if (!nextCursor) {
            failures.push(prefix('issues pageInfo advertised more pages without endCursor'));
            break
        }

        if (seenCursors.has(nextCursor)) {
            failures.push(prefix('issues pagination repeated endCursor'));
            break
        }

        if (pages >= maxIssuePages) {
            failures.push(prefix(`open issues truncated at ${maxIssuePages}-page bound`));
            break
        }

        seenCursors.add(nextCursor);
        after = nextCursor
    }

    return {issues, failures}
}

/**
 * @summary Validates an open GraphQL issue's `assignees` and `notes` connections and paginates
 * earlier note pages backward via `LIST_PROJECT_ISSUE_NOTES` when `notes.pageInfo.hasPreviousPage`
 * is `true`, recording degraded coverage whenever a bound or malformed page stops completion.
 * @param {Object} issue
 * @param {Object} options
 * @returns {Promise<{issue: Object, failures: String[]}>}
 * @private
 */
async function hydrateIssueCollections(issue, {
    fallbackProjectPath,
    forgeHost,
    cleanToken,
    query,
    runQuery,
    noteLimit,
    maxNotePages,
    maxNoteRequests,
    noteBudget
}) {
    const
        issueFailures = [],
        iid           = getPositiveInt(issue.iid),
        resolvedPath  = resolveProjectPath(issue, fallbackProjectPath),
        issueRef      = `${resolvedPath ?? fallbackProjectPath ?? ''}#${iid ?? '?'}`;

    if (iid === null) {
        return {issue, failures: [`${issueRef}: malformed issue without valid iid`]}
    }

    if (typeof issue.state !== 'string' || !issue.state.trim()) {
        return {issue, failures: [`${issueRef}: malformed issue without state`]}
    }

    if (!isOpenState(issue.state)) {
        return {issue, failures: []}
    }

    if (!isRecord(issue.assignees) || !Array.isArray(issue.assignees.nodes)) {
        issueFailures.push(`${issueRef}: missing or malformed assignees list`)
    } else if (hasMalformedObjects(issue.assignees.nodes)) {
        issueFailures.push(`${issueRef}: malformed entry in assignees list`)
    }

    const notesConn = issue.notes;

    if (!isRecord(notesConn)) {
        issueFailures.push(`${issueRef}: missing or malformed notes connection`);
        return {issue, failures: issueFailures}
    }

    if (!Array.isArray(notesConn.nodes)) {
        issueFailures.push(`${issueRef}: missing or malformed notes list`);
        return {issue, failures: issueFailures}
    }

    const collectedNotes = [];

    if (collectValidObjects(notesConn.nodes, collectedNotes)) {
        issueFailures.push(`${issueRef}: malformed entry in notes list`)
    }

    const inlinePageInfo = notesConn.pageInfo;

    if (!isRecord(inlinePageInfo) || typeof inlinePageInfo.hasPreviousPage !== 'boolean') {
        issueFailures.push(`${issueRef}: missing or malformed notes pageInfo`);
        return {issue: {...issue, notes: {nodes: collectedNotes}}, failures: issueFailures}
    }

    if (!inlinePageInfo.hasPreviousPage) {
        return {issue: {...issue, notes: {nodes: collectedNotes}}, failures: issueFailures}
    }

    if (!resolvedPath) {
        issueFailures.push(`${issueRef}: cannot paginate earlier notes without project path`);
        return {issue: {...issue, notes: {nodes: collectedNotes}}, failures: issueFailures}
    }

    const seenNoteCursors = new Set();
    let   pagesRead       = 1,
          hasPreviousPage = true,
          beforeCursor    = nonEmptyString(inlinePageInfo.startCursor);

    while (hasPreviousPage) {
        if (!beforeCursor) {
            issueFailures.push(`${issueRef}: notes pageInfo advertised earlier pages without startCursor`);
            break
        }

        if (seenNoteCursors.has(beforeCursor)) {
            issueFailures.push(`${issueRef}: notes pagination repeated startCursor`);
            break
        }

        if (pagesRead >= maxNotePages) {
            issueFailures.push(`${issueRef}: notes truncated at ${maxNotePages}-page bound`);
            break
        }

        if (noteBudget.used >= maxNoteRequests) {
            issueFailures.push(`${issueRef}: notes truncated at ${maxNoteRequests}-request bound`);
            break
        }

        seenNoteCursors.add(beforeCursor);
        noteBudget.used++;

        const cursorForPage = beforeCursor;
        let   noteData;

        try {
            noteData = await runQuery(
                `notes\0${forgeHost}\0${cleanToken}\0${resolvedPath}\0${iid}\0${cursorForPage}`,
                () => query(LIST_PROJECT_ISSUE_NOTES, {
                    fullPath: resolvedPath,
                    iid     : String(iid),
                    last    : noteLimit,
                    before  : cursorForPage
                })
            )
        } catch (error) {
            issueFailures.push(`${issueRef}: notes read failed: ${normalizeReason(error)}`);
            break
        }

        const nextNotes = noteData?.project?.issue?.notes;

        if (!isRecord(nextNotes) || !Array.isArray(nextNotes.nodes)) {
            issueFailures.push(`${issueRef}: missing or malformed notes page`);
            break
        }

        if (collectValidObjects(nextNotes.nodes, collectedNotes)) {
            issueFailures.push(`${issueRef}: malformed entry in notes page`)
        }

        pagesRead++;

        const nextPageInfo = nextNotes.pageInfo;

        if (!isRecord(nextPageInfo) || typeof nextPageInfo.hasPreviousPage !== 'boolean') {
            issueFailures.push(`${issueRef}: missing or malformed notes pageInfo`);
            break
        }

        hasPreviousPage = nextPageInfo.hasPreviousPage;
        beforeCursor    = nonEmptyString(nextPageInfo.startCursor)
    }

    return {issue: {...issue, notes: {nodes: collectedNotes}}, failures: issueFailures}
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectValidObjects(list, target) {
    let malformed = false;

    for (let i = 0; i < list.length; i++) {
        const item = list[i];

        if (!Object.hasOwn(list, i) || !isRecord(item)) {
            malformed = true;
            continue
        }

        target.push(item)
    }

    return malformed
}

function hasMalformedObjects(list) {
    for (let i = 0; i < list.length; i++) {
        if (!Object.hasOwn(list, i) || !isRecord(list[i])) {
            return true
        }
    }

    return false
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value : null
}

function assertPositiveInt(value, name) {
    if (!Number.isInteger(value) || value < 1) {
        throw new TypeError(`[gitlabLaneReader] ${name} must be a positive integer`)
    }
}

function assertNonNegativeInt(value, name) {
    if (!Number.isInteger(value) || value < 0) {
        throw new TypeError(`[gitlabLaneReader] ${name} must be a non-negative integer`)
    }
}

function isOpenState(state) {
    const normalized = String(state ?? '').trim().toUpperCase();

    return normalized === 'OPENED' || normalized === 'OPEN'
}

function resolveProjectPath(issue, fallback) {
    for (const candidate of [issue.projectPath, issue.repoSlug, issue.fullPath, issue.project?.fullPath, fallback]) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim().replace(/^\/+|\/+$/g, '')
        }
    }

    for (const ref of [issue.reference, issue.references?.full]) {
        if (typeof ref === 'string') {
            const match = /^(.+)#\d+$/.exec(ref.trim());
            if (match?.[1]) return match[1].trim().replace(/^\/+|\/+$/g, '')
        }
    }

    const webUrl = issue.webUrl ?? issue.web_url;

    if (typeof webUrl === 'string' && webUrl.trim()) {
        try {
            const match = /^\/(.+?)(?:\/-)?\/issues\/\d+/.exec(new URL(webUrl.trim()).pathname);
            if (match?.[1]) return match[1]
        } catch {}
    }

    return null
}

function extractNotes(issue) {
    return asArray(issue.notes?.nodes ?? issue.notes ?? issue.comments?.nodes ?? issue.comments)
}

function extractAssignees(issue) {
    const raw = issue.assignees?.nodes ?? (Array.isArray(issue.assignees) ? issue.assignees : (issue.assignee ? [issue.assignee] : []));

    return asArray(raw).map(getUsername).filter(Boolean)
}

function getUsername(value) {
    if (!value) return null;

    const raw = typeof value === 'string' ? value : (value.username ?? value.login ?? value.name ?? null);

    if (typeof raw !== 'string') return null;

    const clean = raw.trim().replace(/^@/, '');

    return clean || null
}

function getPositiveInt(value) {
    const number = Number(value);

    return Number.isInteger(number) && number > 0 ? number : null
}

function toIsoString(value, fallback = new Date()) {
    const date = value == null ? new Date(NaN) : (value instanceof Date ? value : new Date(value));

    if (!Number.isNaN(date.getTime())) return date.toISOString();

    const fallbackDate = fallback instanceof Date ? fallback : new Date(fallback);

    return fallbackDate.toISOString()
}

function normalizeReason(error) {
    const raw = String(error?.message ?? error ?? 'source unavailable').replace(/\s+/g, ' ').trim();

    return redactCredentials(raw).slice(0, REASON_MAX)
}

function asArray(value) {
    return Array.isArray(value) ? value : []
}

export default createGitLabLaneReader;
