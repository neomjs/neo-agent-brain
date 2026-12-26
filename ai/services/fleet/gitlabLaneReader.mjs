import {FLEET_COCKPIT_SOURCES}                              from '../../../src/fleet/contract/cockpit.mjs';
import {LIST_ASSIGNED_LANE_ISSUES, LIST_PROJECT_LANE_ISSUES} from '../gitlab-workflow/queries/issueQueries.mjs';
import {LANE_CLAIM_PATTERN}                                  from './fleetPrLaneActivityAdapter.mjs';
import {isOnInstance}                                        from './provisionAgentRepo.mjs';
import {redactCredentials}                                   from './redactCredentials.mjs';

/**
 * @module ai/services/fleet/gitlabLaneReader
 * @summary Reads open GitLab issue assignments and `[lane-claim]` notes for registered GitLab seats
 * from each seat's own `forgeHost` and PAT, mapping them onto the Fleet cockpit lane-fact contract.
 */

export const DEFAULT_GITLAB_LANE_TIMEOUT_MS  = 15000;
export const DEFAULT_GITLAB_LANE_ISSUE_LIMIT = 50;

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
 * Reads every registered GitLab seat from its own `forgeHost` using its own PAT. Returns `null` when
 * no GitLab seats are registered (zero network I/O on GitHub-only fleets).
 * @param {Object}   options
 * @param {Function} options.listDefinitions   `() => Object[]` registry definitions.
 * @param {Function} options.resolveCredential `(agentId) => String|null` seat PAT resolver.
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @param {Function} [options.createQuery]     `({forgeHost, token}) => query` transport seam.
 * @param {Number}   [options.timeoutMs=DEFAULT_GITLAB_LANE_TIMEOUT_MS]
 * @param {Number}   [options.issueLimit=DEFAULT_GITLAB_LANE_ISSUE_LIMIT]
 * @param {Function} [options.now]             `() => epoch ms`.
 * @returns {Function} `() => Promise<{capability, claims, assignments, seats}|null>`
 */
export function createGitLabLaneReader({
    listDefinitions,
    resolveCredential,
    fetchImpl   = globalThis.fetch,
    createQuery = ({forgeHost, token}) => createGitLabGraphqlQuery({forgeHost, token, fetchImpl, timeoutMs}),
    timeoutMs   = DEFAULT_GITLAB_LANE_TIMEOUT_MS,
    issueLimit  = DEFAULT_GITLAB_LANE_ISSUE_LIMIT,
    now         = () => Date.now()
} = {}) {
    if (typeof listDefinitions !== 'function' || typeof resolveCredential !== 'function') {
        throw new TypeError('[gitlabLaneReader] listDefinitions and resolveCredential must be injected')
    }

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
                cleanToken    = token.trim(),
                query         = createQuery({forgeHost, token: cleanToken}),
                projects      = gitlabProjectsOf({...seat, forgeHost}),
                seatIssues    = [],
                seatFailures  = [];

            if (projects.length > 0) {
                const projectOutcomes = await Promise.all(projects.map(async projectPath => {
                    try {
                        const data = await runQuery(`project\0${forgeHost}\0${cleanToken}\0${projectPath}`, () =>
                            query(LIST_PROJECT_LANE_ISSUES, {fullPath: projectPath, first: issueLimit})
                        );

                        if (!data?.project) {
                            return {ok: false, reason: `${projectPath}: project not found or unreadable`}
                        }

                        const
                            resolvedPath = typeof data.project.fullPath === 'string' && data.project.fullPath.trim()
                                ? data.project.fullPath.trim()
                                : projectPath,
                            nodes        = asArray(data.project.issues?.nodes).filter(Boolean)
                                .map(node => ({...node, projectPath: node.projectPath ?? resolvedPath}));

                        return {ok: true, nodes}
                    } catch (error) {
                        return {ok: false, reason: `${projectPath}: ${normalizeReason(error)}`}
                    }
                }));

                for (const outcome of projectOutcomes) {
                    if (outcome.ok) seatIssues.push(...outcome.nodes);
                    else            seatFailures.push(outcome.reason)
                }
            } else {
                try {
                    const data = await runQuery(`assigned\0${forgeHost}\0${cleanToken}\0${login.toLowerCase()}`, () =>
                        query(LIST_ASSIGNED_LANE_ISSUES, {assigneeUsernames: [login], first: issueLimit})
                    );

                    seatIssues.push(...asArray(data?.issues?.nodes).filter(Boolean))
                } catch (error) {
                    seatFailures.push(normalizeReason(error))
                }
            }

            const
                facts      = createGitLabIssueLaneFacts(seatIssues, {capturedAt, forgeHost}),
                loginLower = login.toLowerCase(),
                forSeat    = list => list
                    .filter(fact => fact.agentId.toLowerCase() === loginLower)
                    .map(fact => ({...fact, agentId: login}));

            return {
                seatId,
                state      : seatFailures.length > 0 ? 'degraded' : 'wired',
                reason     : seatFailures.length > 0 ? normalizeReason(seatFailures.join(' · ')) : null,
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
