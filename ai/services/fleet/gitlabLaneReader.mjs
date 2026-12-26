import {FLEET_COCKPIT_SOURCES}                                                         from '../../../src/fleet/contract/cockpit.mjs';
import {LIST_ASSIGNED_LANE_ISSUES, LIST_PROJECT_ISSUE_NOTES, LIST_PROJECT_LANE_ISSUES} from '../gitlab-workflow/queries/issueQueries.mjs';
import {LANE_CLAIM_PATTERN}                                                            from './fleetPrLaneActivityAdapter.mjs';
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
}                                                                                      from './gitlabOpenWorkProducer.mjs';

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

export {createGitLabGraphqlQuery, gitlabProjectsOf, normalizeGitLabForgeHost};

const ISSUE_PATH_SPEC = Object.freeze({sigil: '#', segment: 'issues'});

/**
 * @summary Maps GitLab issue payloads (GraphQL or REST shaped) into forge-neutral lane facts with
 * `forge: 'gitlab'` and `gitlab-workflow:*` sources. Closed issues and system notes are ignored.
 * @param {Object[]}    [issues=[]]
 * @param {Object}      [options={}]
 * @param {Date|String} [options.capturedAt] Fallback timestamp.
 * @param {String|null} [options.forgeHost=null] Seat's normalized `https` GitLab origin.
 * @param {String|null} [options.projectPath=null] Fallback project full path.
 * @returns {{assignments: Object[], claims: Object[]}}
 */
export function createGitLabIssueLaneFacts(issues = [], {capturedAt = new Date(), forgeHost = null, projectPath = null} = {}) {
    const
        origin      = normalizeGitLabForgeHost(forgeHost),
        claims      = new Map(),
        assignments = new Map();

    for (const issue of asArray(issues).filter(Boolean)) {
        const iid = getPositiveInt(issue.iid ?? issue.number);

        if (iid === null || !isOpenState(issue.state)) continue;

        const
            slug      = resolveGitLabProjectPath(issue, projectPath, ISSUE_PATH_SPEC),
            title     = typeof issue.title === 'string' && issue.title.trim() ? issue.title.trim() : null,
            ref       = `${slug ?? ''}#${iid}`,
            line      = title ? `${ref} ${title}` : ref,
            updatedAt = toIsoString(issue.updatedAt ?? issue.updated_at ?? issue.createdAt ?? issue.created_at, capturedAt),
            hostField = origin ? {forgeHost: origin} : {};

        for (const note of extractNotes(issue)) {
            if (!note || note.system === true) continue;

            const
                author = getUsername(note.author ?? note.user),
                body   = typeof note.body === 'string' ? note.body : '';

            if (!author || !LANE_CLAIM_PATTERN.test(body)) continue;

            keepNewest(claims, `${origin ?? ''}\0${author.toLowerCase()}`, {
                agentId: author,
                forge  : 'gitlab',
                ...hostField,
                issue     : ref,
                line,
                occurredAt: toIsoString(note.createdAt ?? note.created_at, updatedAt),
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane
            })
        }

        for (const assignee of extractAssignees(issue)) {
            keepNewest(assignments, `${origin ?? ''}\0${assignee.toLowerCase()}`, {
                agentId: assignee,
                forge  : 'gitlab',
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

    assertIntBound(issueLimit,      'issueLimit',      1, 'positive');
    assertIntBound(noteLimit,       'noteLimit',       1, 'positive');
    assertIntBound(maxIssuePages,   'maxIssuePages',   1, 'positive');
    assertIntBound(maxNotePages,    'maxNotePages',    1, 'positive');
    assertIntBound(maxNoteRequests, 'maxNoteRequests', 0, 'non-negative');

    return async () => {
        const gitlabSeats = asArray(listDefinitions()).filter(seat => seat?.forge === 'gitlab');

        if (gitlabSeats.length === 0) return null;

        const
            capturedAt     = new Date(now()).toISOString(),
            inFlight       = new Map(),
            seats          = {},
            allClaims      = new Map(),
            allAssignments = new Map(),
            failures       = [],
            runQuery       = (cacheKey, exec) => {
                if (!inFlight.has(cacheKey)) inFlight.set(cacheKey, Promise.resolve().then(exec));
                return inFlight.get(cacheKey)
            };

        const results = await Promise.all(gitlabSeats.map(async seat => {
            const
                seatId        = seat.id,
                login         = getUsername(seat.githubUsername),
                forgeHost     = normalizeGitLabForgeHost(seat.forgeHost),
                token         = typeof seatId === 'string' && seatId ? resolveCredential(seatId) : null,
                missingReason = !login
                    ? 'no GitLab login configured for this seat'
                    : (!forgeHost
                        ? "missing or invalid GitLab 'forgeHost'"
                        : (typeof token !== 'string' || !token.trim() ? 'no GitLab PAT stored for this seat' : null));

            if (missingReason) {
                return {seatId, state: 'degraded', reason: missingReason, claims: [], assignments: []}
            }

            const
                cleanToken   = token.trim(),
                query        = createQuery({forgeHost, token: cleanToken}),
                projects     = gitlabProjectsOf({...seat, forgeHost}),
                readConfig   = {forgeHost, cleanToken, query, runQuery, noteLimit, maxIssuePages, maxNotePages, maxNoteRequests},
                pageVars     = (extra, after) => ({...extra, first: issueLimit, after, notesLimit: noteLimit}),
                seatIssues   = [],
                seatFailures = [];

            const outcomes = projects.length > 0
                ? await Promise.all(projects.map(projectPath =>
                    runQuery(`project\0${forgeHost}\0${cleanToken}\0${projectPath}`, () =>
                        readPaginatedIssues({
                            readConfig,
                            label            : projectPath,
                            fetchPage        : after => query(LIST_PROJECT_LANE_ISSUES, pageVars({fullPath: projectPath}, after)),
                            extractConnection: data => {
                                if (!isRecord(data)) return {error: `${projectPath}: malformed GraphQL response`};
                                if (!isRecord(data.project)) return {error: `${projectPath}: project not found or unreadable`};

                                return {
                                    connection         : data.project.issues,
                                    fallbackProjectPath: nonEmptyString(data.project.fullPath)?.trim() ?? projectPath
                                }
                            }
                        })
                    )
                ))
                : [await runQuery(`assigned\0${forgeHost}\0${cleanToken}\0${login.toLowerCase()}`, () =>
                    readPaginatedIssues({
                        readConfig,
                        label            : null,
                        fetchPage        : after => query(LIST_ASSIGNED_LANE_ISSUES, pageVars({assigneeUsernames: [login]}, after)),
                        extractConnection: data => isRecord(data)
                            ? {connection: data.issues, fallbackProjectPath: null}
                            : {error: 'malformed GraphQL response'}
                    })
                )];

            for (const outcome of outcomes) {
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

            for (const claim of result.claims)           keepNewest(allClaims,      `${claim.forgeHost ?? ''}\0${claim.agentId}`,           claim);
            for (const assignment of result.assignments) keepNewest(allAssignments, `${assignment.forgeHost ?? ''}\0${assignment.agentId}`, assignment)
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
async function readPaginatedIssues({label, fetchPage, extractConnection, readConfig}) {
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

        if (!isRecord(connection) || !Array.isArray(connection.nodes)) {
            failures.push(prefix(isRecord(connection) ? 'missing or malformed issues list' : 'missing or malformed issues connection'));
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
                hydrated = await hydrateIssueCollections(issue, {...readConfig, fallbackProjectPath, noteBudget});

            issues.push(hydrated.issue);
            if (hydrated.failures.length > 0) failures.push(...hydrated.failures)
        }

        pages++;

        const step = advanceCursor({
            pageInfo  : connection.pageInfo,
            hasMoreKey: 'hasNextPage',
            cursorKey : 'endCursor',
            seenCursors,
            pagesRead : pages,
            maxPages  : readConfig.maxIssuePages,
            entity    : 'issues',
            moreWord  : 'more',
            boundLabel: 'open issues'
        });

        if (step.error) {
            failures.push(prefix(step.error));
            break
        }

        if (step.done) break;
        after = step.cursor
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
        resolvedPath  = resolveGitLabProjectPath(issue, fallbackProjectPath, ISSUE_PATH_SPEC),
        issueRef      = `${resolvedPath ?? fallbackProjectPath ?? ''}#${iid ?? '?'}`;

    if (iid === null) return {issue, failures: [`${issueRef}: malformed issue without valid iid`]};
    if (typeof issue.state !== 'string' || !issue.state.trim()) return {issue, failures: [`${issueRef}: malformed issue without state`]};
    if (!isOpenState(issue.state)) return {issue, failures: []};

    if (!isRecord(issue.assignees) || !Array.isArray(issue.assignees.nodes)) {
        issueFailures.push(`${issueRef}: missing or malformed assignees list`)
    } else if (collectValidObjects(issue.assignees.nodes)) {
        issueFailures.push(`${issueRef}: malformed entry in assignees list`)
    }

    const notesConn = issue.notes;

    if (!isRecord(notesConn) || !Array.isArray(notesConn.nodes)) {
        issueFailures.push(`${issueRef}: ${isRecord(notesConn) ? 'missing or malformed notes list' : 'missing or malformed notes connection'}`);
        return {issue, failures: issueFailures}
    }

    const
        collectedNotes = [],
        finish         = () => ({issue: {...issue, notes: {nodes: collectedNotes}}, failures: issueFailures});

    if (collectValidObjects(notesConn.nodes, collectedNotes)) {
        issueFailures.push(`${issueRef}: malformed entry in notes list`)
    }

    const inlinePageInfo = notesConn.pageInfo;

    if (!isRecord(inlinePageInfo) || typeof inlinePageInfo.hasPreviousPage !== 'boolean') {
        issueFailures.push(`${issueRef}: missing or malformed notes pageInfo`);
        return finish()
    }

    if (!inlinePageInfo.hasPreviousPage) return finish();

    if (!resolvedPath) {
        issueFailures.push(`${issueRef}: cannot paginate earlier notes without project path`);
        return finish()
    }

    const seenNoteCursors = new Set();
    let   pageInfo        = inlinePageInfo,
          pagesRead       = 1;

    while (true) {
        const step = advanceCursor({
            pageInfo,
            hasMoreKey : 'hasPreviousPage',
            cursorKey  : 'startCursor',
            seenCursors: seenNoteCursors,
            pagesRead,
            maxPages   : maxNotePages,
            entity     : 'notes',
            moreWord   : 'earlier',
            boundLabel : 'notes'
        });

        if (step.error) {
            issueFailures.push(`${issueRef}: ${step.error}`);
            break
        }

        if (step.done) break;

        if (noteBudget.used >= maxNoteRequests) {
            issueFailures.push(`${issueRef}: notes truncated at ${maxNoteRequests}-request bound`);
            break
        }

        noteBudget.used++;

        let noteData;

        try {
            noteData = await runQuery(
                `notes\0${forgeHost}\0${cleanToken}\0${resolvedPath}\0${iid}\0${step.cursor}`,
                () => query(LIST_PROJECT_ISSUE_NOTES, {
                    fullPath: resolvedPath,
                    iid     : String(iid),
                    last    : noteLimit,
                    before  : step.cursor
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
        pageInfo = nextNotes.pageInfo
    }

    return finish()
}

function advanceCursor({pageInfo, hasMoreKey, cursorKey, seenCursors, pagesRead, maxPages, entity, moreWord, boundLabel}) {
    if (!isRecord(pageInfo) || typeof pageInfo[hasMoreKey] !== 'boolean') {
        return {done: true, error: `missing or malformed ${entity} pageInfo`}
    }

    if (!pageInfo[hasMoreKey]) return {done: true};

    const cursor = nonEmptyString(pageInfo[cursorKey]);

    if (!cursor) return {done: true, error: `${entity} pageInfo advertised ${moreWord} pages without ${cursorKey}`};
    if (seenCursors.has(cursor)) return {done: true, error: `${entity} pagination repeated ${cursorKey}`};
    if (pagesRead >= maxPages) return {done: true, error: `${boundLabel} truncated at ${maxPages}-page bound`};

    seenCursors.add(cursor);

    return {done: false, cursor}
}

function keepNewest(map, key, fact) {
    const known = map.get(key);

    if (!known || Date.parse(fact.occurredAt) > Date.parse(known.occurredAt)) {
        map.set(key, fact)
    }
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectValidObjects(list, target = null) {
    let malformed = false;

    for (let i = 0; i < list.length; i++) {
        const item = list[i];

        if (!Object.hasOwn(list, i) || !isRecord(item)) {
            malformed = true;
            continue
        }

        target?.push(item)
    }

    return malformed
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value : null
}

function assertIntBound(value, name, min, label) {
    if (!Number.isInteger(value) || value < min) {
        throw new TypeError(`[gitlabLaneReader] ${name} must be a ${label} integer`)
    }
}

function isOpenState(state) {
    const normalized = normalizeUpper(state);

    return normalized === 'OPENED' || normalized === 'OPEN'
}

function extractNotes(issue) {
    return asArray(issue.notes?.nodes ?? issue.notes ?? issue.comments?.nodes ?? issue.comments)
}

function extractAssignees(issue) {
    const raw = issue.assignees?.nodes ?? (Array.isArray(issue.assignees) ? issue.assignees : (issue.assignee ? [issue.assignee] : []));

    return asArray(raw).map(getUsername).filter(Boolean)
}

export default createGitLabLaneReader;
