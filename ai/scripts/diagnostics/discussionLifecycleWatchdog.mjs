import fs                              from 'node:fs/promises';
import path                            from 'node:path';
import process                         from 'node:process';
import {Command, InvalidArgumentError} from 'commander';
import {isEntryModule}                 from '../../services/shared/isEntryModule.mjs';
import {classifyGraduationScope}       from '../../services/github-workflow/shared/discussionRoutingDisposition.mjs';
import {
    DEFAULT_MAX_SNAPSHOT_AGE_HOURS,
    DEFAULT_STALE_DAYS,
    auditDiscussions,
    loadDiscussionsFromDir,
    loadFixture,
    resolveDiscussionsDir,
    resolveSnapshotFreshness
} from './audit-discussion-lifecycle.mjs';

/**
 * @module ai/scripts/diagnostics/discussionLifecycleWatchdog
 * @summary Maintains one idempotent standing GitHub alarm issue for live-verified whole-Discussion
 * `graduated-open` Ideation Sandbox Discussions.
 *
 * Strictly read-only toward GitHub Discussions: never closes, edits, or comments on a Discussion.
 * Only `graduated-open` candidates verified as live-open and whole-Discussion graduated escalate;
 * partial-track graduations, live-closed Discussions, `resolved-only-review`, and `stale-open`
 * stay out of the standing alarm.
 */

const
    ALARM_MARKER_TAG         = 'neo-watchdog:discussion-lifecycle',
    ALARM_MARKER_RE          = /<!--\s*neo-watchdog:discussion-lifecycle(?:\s+(\{[\s\S]*?\}))?\s*-->/,
    DEFAULT_ALARM_LABELS     = Object.freeze(['ai', 'bug']),
    DEFAULT_ALARM_REPO       = 'neomjs/neo-agent-brain',
    DEFAULT_ALARM_TITLE      = '[Watchdog] Graduated-open Ideation Sandbox Discussions',
    DEFAULT_DISCUSSIONS_REPO = 'neomjs/neo',
    GITHUB_API_TIMEOUT_MS    = 15000,
    LIVE_QUERY_BATCH_SIZE    = 25,
    MAX_OPEN_ALARM_PAGES     = 10,
    REPO_COORDINATE_RE       = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/(?!\.\.?$)[\w.-]+$/;

/**
 * @summary Parses a positive finite numeric value, throwing loudly on blank or invalid input.
 * @param {String|Number} value Raw input.
 * @param {String} [label='value'] Option or env name for diagnostic messages.
 * @returns {Number}
 */
function parsePositiveNumberStrict(value, label = 'value') {
    const raw    = typeof value === 'string' ? value.trim() : value;
    const parsed = raw === '' ? Number.NaN : Number(raw);

    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`discussionLifecycleWatchdog: ${label} must be a positive finite number, got '${value}'`)
    }

    return parsed
}

/**
 * @summary Parses an optional env threshold: unset/empty uses default; any non-empty unparseable
 * string fails loud so broken workflow inputs never silently fall back.
 * @param {String|Number|undefined|null} value Raw env value.
 * @param {Number} defaultValue Fallback when absent or empty string.
 * @param {String} name Env variable name.
 * @returns {Number}
 */
function parseOptionalPositiveNumberEnv(value, defaultValue, name) {
    if (value === undefined || value === null || value === '') return defaultValue;
    return parsePositiveNumberStrict(value, name)
}

/**
 * @summary Parses an optional boolean env variable, failing loud on unrecognized non-empty strings.
 * @param {String|Boolean|undefined|null} value Raw env value.
 * @param {Boolean} defaultValue Fallback when absent or empty string.
 * @param {String} name Env variable name.
 * @returns {Boolean}
 */
function parseOptionalBooleanEnv(value, defaultValue, name) {
    if (value === undefined || value === null || value === '') return defaultValue;
    if (typeof value === 'boolean') return value;

    const normalized = String(value).trim().toLowerCase();

    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;

    throw new Error(`discussionLifecycleWatchdog: ${name} must be 'true' or 'false', got '${value}'`)
}

/**
 * @summary Validates an `owner/repo` coordinate.
 * @param {String} raw Candidate repository string.
 * @param {String} [label='repo'] Option name for diagnostic messages.
 * @returns {{owner: String, repo: String, fullName: String}}
 */
function parseRepoCoordinate(raw, label = 'repo') {
    const trimmed = String(raw || '').trim();

    if (!REPO_COORDINATE_RE.test(trimmed)) {
        throw new Error(`discussionLifecycleWatchdog: ${label} must be a valid owner/repo coordinate, got '${raw}'`)
    }

    const [owner, repo] = trimmed.split('/');

    return {owner, repo, fullName: `${owner}/${repo}`}
}

/**
 * @summary Parses a Commander numeric option, throwing `InvalidArgumentError` on bad values.
 * @param {String} value Raw CLI flag value.
 * @returns {Number}
 */
function parseCliPositiveNumber(value) {
    try {
        return parsePositiveNumberStrict(value, 'numeric option')
    } catch (error) {
        throw new InvalidArgumentError(error.message)
    }
}

/**
 * @summary Parses a Commander ISO date option.
 * @param {String} value Raw CLI date value.
 * @returns {Date}
 */
function parseCliDate(value) {
    const parsed = new Date(value);

    if (Number.isNaN(parsed.getTime())) {
        throw new InvalidArgumentError(`must be a valid date, got '${value}'`)
    }

    return parsed
}

/**
 * @summary Emits the machine-readable HTML marker embedded in the standing alarm issue body.
 * @param {Object} [options={}]
 * @param {Number[]} [options.trackedNumbers=[]] Discussion numbers actively tracked by the alarm.
 * @param {Boolean} [options.drill=false] Whether the alarm was opened/updated by `forceBreach`.
 * @returns {String}
 */
function buildAlarmMarker({trackedNumbers = [], drill = false} = {}) {
    const tracked = [...new Set(trackedNumbers.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
    return `<!-- ${ALARM_MARKER_TAG} ${JSON.stringify({drill: Boolean(drill), tracked})} -->`
}

/**
 * @summary Extracts tracked discussion numbers and drill state from a standing alarm body marker.
 * @param {String} [body=''] Issue Markdown body.
 * @returns {{matched: Boolean, tracked: Number[], drill: Boolean}}
 */
function parseAlarmMarker(body = '') {
    const match = String(body || '').match(ALARM_MARKER_RE);

    if (!match) return {matched: false, tracked: [], drill: false};
    if (!match[1]) return {matched: true, tracked: [], drill: false};

    try {
        const parsed  = JSON.parse(match[1]);
        const tracked = Array.isArray(parsed?.tracked)
            ? [...new Set(parsed.tracked.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
            : [];
        return {matched: true, tracked, drill: parsed?.drill === true}
    } catch {
        return {matched: true, tracked: [], drill: false}
    }
}

/**
 * @summary Determines whether an open GitHub issue is the watchdog's standing alarm issue.
 * @param {Object} issue Issue summary `{number, title, body}`.
 * @param {String} [alarmTitle=DEFAULT_ALARM_TITLE] Canonical standing alarm title.
 * @returns {Boolean}
 */
function isStandingAlarmIssue(issue, alarmTitle = DEFAULT_ALARM_TITLE) {
    if (!issue || issue.pull_request) return false;
    if (ALARM_MARKER_RE.test(String(issue.body || ''))) return true;
    return String(issue.title || '').trim() === String(alarmTitle || '').trim()
}

/**
 * @summary Formats snapshot freshness unambiguously so an unknown age always stays `UNKNOWN`
 * and is never collapsed into `0h` or presented as current.
 * @param {Object|null|undefined} snapshot Snapshot metadata `{ageHours, ingestedAt, reason, source}`.
 * @param {Number} [maxSnapshotAgeHours=DEFAULT_MAX_SNAPSHOT_AGE_HOURS] Freshness bound in hours.
 * @returns {{status: 'FRESH'|'STALE'|'UNKNOWN', ageHours: Number|null, ingestedAt: String|null, maxSnapshotAgeHours: Number, reason: String|null, summaryLine: String}}
 */
function formatSnapshotFreshness(snapshot, maxSnapshotAgeHours = DEFAULT_MAX_SNAPSHOT_AGE_HOURS) {
    const safe       = snapshot && typeof snapshot === 'object' ? snapshot : null;
    const ageHours   = safe && typeof safe.ageHours === 'number' && Number.isFinite(safe.ageHours) ? safe.ageHours : null;
    const ingestedAt = safe?.ingestedAt ?? null;
    const reason     = safe?.reason ?? (safe ? null : 'snapshot freshness was not measured');

    if (ageHours === null) {
        const detail    = reason || 'snapshot age unavailable';
        const timestamp = ingestedAt === null ? '' : ` (raw timestamp: \`${ingestedAt}\`)`;

        return {
            status     : 'UNKNOWN',
            ageHours   : null,
            ingestedAt,
            maxSnapshotAgeHours,
            reason     : detail,
            summaryLine: `UNKNOWN — ${detail}${timestamp}. Snapshot age could not be measured and must NOT be treated as current.`
        }
    }

    const stale = ageHours > maxSnapshotAgeHours;

    return {
        status     : stale ? 'STALE' : 'FRESH',
        ageHours,
        ingestedAt,
        maxSnapshotAgeHours,
        reason,
        summaryLine: stale
            ? `STALE — refreshed \`${ingestedAt}\` (${ageHours}h ago; bound ${maxSnapshotAgeHours}h). Snapshot lags current GitHub state.`
            : `FRESH — refreshed \`${ingestedAt}\` (${ageHours}h ago; bound ${maxSnapshotAgeHours}h).`
    }
}

/**
 * @summary Builds one batched read-only GraphQL query resolving current open/closed state and root
 * body for up to 25 Discussions in a single round-trip.
 * @param {Number[]} numbers Positive integer Discussion numbers.
 * @returns {String}
 */
function buildLiveDiscussionStatesQuery(numbers) {
    const selections = numbers.map(number =>
        `      d${number}: discussion(number: ${number}) { number title url closed stateReason updatedAt body }`
    ).join('\n');

    return `query LiveDiscussionStates($owner: String!, $repo: String!) {\n  repository(owner: $owner, name: $repo) {\n${selections}\n  }\n}`
}

/**
 * @summary Creates a read-only GitHub GraphQL fetcher that resolves live Discussion states.
 * Never invokes any mutation.
 * @param {Object} [options={}]
 * @param {String} [options.token] GitHub personal or Actions token with read access to Discussions.
 * @param {Function} [options.fetchFn=globalThis.fetch] Injectable HTTP fetch implementation.
 * @param {String} [options.graphqlUrl='https://api.github.com/graphql'] GraphQL endpoint.
 * @returns {Function}
 */
function createGithubGraphqlDiscussionStateFetcher({
    token,
    fetchFn    = globalThis.fetch,
    graphqlUrl = 'https://api.github.com/graphql'
} = {}) {
    return async function fetchLiveDiscussionStates(numbers, {owner, repo}) {
        const cleanNumbers = [...new Set(numbers.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
        const states       = new Map();

        if (cleanNumbers.length === 0) return states;
        if (!token) throw new Error('GITHUB_TOKEN is required to verify live GitHub Discussion state');

        for (let offset = 0; offset < cleanNumbers.length; offset += LIVE_QUERY_BATCH_SIZE) {
            const batch    = cleanNumbers.slice(offset, offset + LIVE_QUERY_BATCH_SIZE);
            const query    = buildLiveDiscussionStatesQuery(batch);
            const response = await fetchFn(graphqlUrl, {
                method : 'POST',
                headers: {
                    Accept        : 'application/vnd.github+json',
                    Authorization : `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'User-Agent'  : 'neo-discussion-lifecycle-watchdog'
                },
                body  : JSON.stringify({query, variables: {owner, repo}}),
                signal: globalThis.AbortSignal.timeout(GITHUB_API_TIMEOUT_MS)
            });

            if (!response.ok) {
                throw new Error(`GitHub GraphQL live-state lookup failed with HTTP ${response.status}`)
            }

            const payload    = await response.json();
            const repository = payload?.data?.repository;
            const errors     = Array.isArray(payload?.errors) ? payload.errors : [];
            const fatal      = errors.filter(error => error?.type !== 'NOT_FOUND');

            if (fatal.length > 0 || !repository) {
                throw new Error(`GitHub GraphQL live-state lookup error: ${fatal[0]?.message || errors[0]?.message || 'missing repository payload'}`)
            }

            for (const number of batch) {
                const node = repository[`d${number}`];

                states.set(number, node ? {
                    found      : true,
                    number     : node.number,
                    title      : node.title,
                    url        : node.url,
                    closed     : node.closed === true,
                    stateReason: node.stateReason ?? null,
                    updatedAt  : node.updatedAt ?? '',
                    body       : typeof node.body === 'string' ? node.body : undefined
                } : {found: false, closed: false, number})
            }
        }

        return states
    }
}

/**
 * @summary Creates the REST issue store for maintaining the watchdog's single standing alarm issue.
 * Scoped strictly to repository Issues — provides zero Discussion write operations.
 * @param {Object} options
 * @param {String} options.owner Repository owner for the alarm issue.
 * @param {String} options.repo Repository name for the alarm issue.
 * @param {String} options.token GitHub token with `issues: write` (or read-only for `--dry-run`).
 * @param {Function} [options.fetchFn=globalThis.fetch] Injectable HTTP fetch implementation.
 * @param {String} [options.apiBaseUrl='https://api.github.com'] GitHub REST API base URL.
 * @returns {Object}
 */
function createGithubIssueAlarmStore({
    owner,
    repo,
    token,
    fetchFn    = globalThis.fetch,
    apiBaseUrl = 'https://api.github.com'
}) {
    const request = async (method, endpoint, body = null) => {
        if (!token && method !== 'GET') {
            throw new Error('GITHUB_TOKEN is required to mutate the standing alarm issue')
        }

        const headers = {
            Accept                : 'application/vnd.github+json',
            'User-Agent'          : 'neo-discussion-lifecycle-watchdog',
            'X-GitHub-Api-Version': '2022-11-28',
            ...(token ? {Authorization: `Bearer ${token}`} : {}),
            ...(body !== null ? {'Content-Type': 'application/json'} : {})
        };

        const response = await fetchFn(`${apiBaseUrl}${endpoint}`, {
            method,
            headers,
            body  : body === null ? undefined : JSON.stringify(body),
            signal: globalThis.AbortSignal.timeout(GITHUB_API_TIMEOUT_MS)
        });

        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new Error(`GitHub Issues API ${method} ${endpoint} failed with HTTP ${response.status}: ${detail.slice(0, 200)}`)
        }

        return response.json()
    };

    return {
        async listOpenAlarms() {
            const issues = [];

            for (let page = 1; page <= MAX_OPEN_ALARM_PAGES; page++) {
                const batch = await request('GET', `/repos/${owner}/${repo}/issues?state=open&per_page=100&page=${page}`);

                if (!Array.isArray(batch) || batch.length === 0) break;
                issues.push(...batch.filter(item => !item.pull_request));
                if (batch.length < 100) break;
            }

            return issues
        },
        createAlarm   : ({title, body, labels}) => request('POST', `/repos/${owner}/${repo}/issues`, {title, body, labels}),
        updateAlarm   : (number, {title, body}) => request('PATCH', `/repos/${owner}/${repo}/issues/${number}`, {title, body}),
        commentOnAlarm: (number, {body}) => request('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, {body}),
        closeAlarm    : (number, {stateReason = 'completed'} = {}) =>
            request('PATCH', `/repos/${owner}/${repo}/issues/${number}`, {state: 'closed', state_reason: stateReason})
    }
}

/**
 * @summary Renders the standing alarm issue body carrying snapshot freshness, live verification
 * status, actionable whole-Discussion findings, informational partial-graduation controls, and
 * non-escalated advisory counts.
 * @param {Object} params
 * @returns {String}
 */
function renderAlarmBody({
    actionableBreaches,
    partialGraduations,
    closedOnGithub,
    advisoryCounts,
    snapshotFreshness,
    discussionsRepo,
    liveVerification,
    drill,
    evaluatedAt
}) {
    const lines = [
        buildAlarmMarker({trackedNumbers: actionableBreaches.map(item => item.number), drill}),
        '',
        '## Discussion Lifecycle Watchdog — Standing Alarm',
        '',
        `- **Evaluated at:** \`${evaluatedAt}\``,
        `- **Discussions repository:** \`${discussionsRepo}\``,
        `- **Snapshot freshness:** ${snapshotFreshness.summaryLine}`,
        `- **Live GitHub verification:** ${liveVerification.summary}`
    ];

    if (drill) {
        lines.push('', '> **DRILL (`forceBreach`):** This standing alarm was opened or updated via an explicit workflow drill. Run `forceRecovery` (or a clean scheduled evaluation with zero whole-Discussion breaches) to close it.')
    }

    lines.push('', '### Actionable Whole-Discussion `graduated-open` Findings', '');

    if (actionableBreaches.length === 0) {
        lines.push('_None (synthetic drill breach active)._')
    } else {
        for (const item of actionableBreaches) {
            const url = item.url || `https://github.com/${discussionsRepo}/discussions/${item.number}`;
            const age = item.ageDays === null || item.ageDays === undefined ? 'age=unknown' : `age=${item.ageDays}d`;
            lines.push(`- [#${item.number}](${url}) — **${item.title}** (\`graduationScope: ${item.graduationScope}\`, ${age}) — verify no scope remains on GitHub, then close as \`RESOLVED\`.`)
        }
    }

    if (partialGraduations.length > 0) {
        lines.push('', '### Partial Graduations Observed (Informational — Not Escalated)', '');

        for (const item of partialGraduations) {
            const url     = item.url || `https://github.com/${discussionsRepo}/discussions/${item.number}`;
            const reasons = item.graduationScopeReasons?.length ? item.graduationScopeReasons.join(', ') : 'partial-scope';
            const excerpt = item.remainingScopeSummary?.[0] ? ` — remaining scope: "${item.remainingScopeSummary[0]}"` : '';
            lines.push(`- [#${item.number}](${url}) — ${item.title} (\`graduationScope: partial\`; cues: \`${reasons}\`)${excerpt}`)
        }
    }

    if (closedOnGithub.length > 0) {
        lines.push('', '### Suppressed Snapshot-Stale Candidates (Already Closed on GitHub)', '', `- ${closedOnGithub.map(item => `#${item.number}`).join(', ')}`)
    }

    lines.push(
        '',
        '### Advisory Findings (Never Escalated)',
        '',
        `- \`resolved-only-review\`: ${advisoryCounts['resolved-only-review'] || 0}`,
        `- \`stale-open\`: ${advisoryCounts['stale-open'] || 0}`,
        '',
        '---',
        '_This watchdog is strictly read-only toward Discussions: it never closes, edits, or comments on any Discussion._'
    );

    return `${lines.join('\n')}\n`
}

/**
 * @summary Renders the recovery comment posted before closing the standing alarm issue.
 * @param {Object} params
 * @returns {String}
 */
function renderRecoveryComment({
    snapshotFreshness,
    forceRecovery,
    closedOnGithub,
    partialGraduations,
    advisoryCounts,
    evaluatedAt
}) {
    const lines = [
        '## Discussion Lifecycle Watchdog — Recovery',
        '',
        forceRecovery
            ? '- **Reason:** Explicit `forceRecovery` dispatch requested alarm closure.'
            : '- **Reason:** Zero live-open whole-Discussion `graduated-open` findings remain.',
        `- **Evaluated at:** \`${evaluatedAt}\``,
        `- **Snapshot freshness:** ${snapshotFreshness.summaryLine}`
    ];

    if (closedOnGithub.length > 0) {
        lines.push(`- **Confirmed closed on GitHub:** ${closedOnGithub.map(item => `#${item.number}`).join(', ')}`)
    }

    if (partialGraduations.length > 0) {
        lines.push(`- **Partial graduations remaining open intentionally (not escalated):** ${partialGraduations.map(item => `#${item.number}`).join(', ')}`)
    }

    lines.push(`- **Advisory counts (never escalated):** \`resolved-only-review\`=${advisoryCounts['resolved-only-review'] || 0}, \`stale-open\`=${advisoryCounts['stale-open'] || 0}`);

    return `${lines.join('\n')}\n`
}

/**
 * @summary Counts non-escalated advisory findings so `stale-open` and `resolved-only-review` stay
 * visible for diagnostics while never triggering the standing alarm.
 * @param {Object[]} candidates Audit candidates.
 * @returns {{'resolved-only-review': Number, 'stale-open': Number}}
 */
function countAdvisoryCandidates(candidates) {
    const counts = {'resolved-only-review': 0, 'stale-open': 0};

    for (const candidate of candidates) {
        if (candidate?.kind === 'resolved-only-review' || candidate?.kind === 'stale-open') {
            counts[candidate.kind]++
        }
    }

    return counts
}

/**
 * @summary Resolves one candidate's effective graduation scope from live body when available,
 * falling back to the synced candidate's precomputed classification.
 * @param {Object} candidate Audit candidate.
 * @param {Object|null} liveState Live GitHub Discussion state, if verified.
 * @returns {{graduationScope: 'whole'|'partial', graduationScopeReasons: String[], remainingScopeSummary: String[], markerRemoved: Boolean}}
 */
function resolveEffectiveGraduationScope(candidate, liveState) {
    if (typeof liveState?.body === 'string') {
        const liveScope = classifyGraduationScope(liveState.body);

        return liveScope.hasGraduationMarker ? {
            graduationScope       : liveScope.graduationScope,
            graduationScopeReasons: liveScope.reasons,
            remainingScopeSummary : liveScope.remainingScopeLines,
            markerRemoved         : false
        } : {
            graduationScope       : 'whole',
            graduationScopeReasons: [],
            remainingScopeSummary : [],
            markerRemoved         : true
        }
    }

    if (typeof candidate?.body === 'string' && candidate.body.trim().length > 0 && !candidate.graduationScope) {
        const bodyScope = classifyGraduationScope(candidate.body.split(/^## Comments\s*$/m)[0]);

        return {
            graduationScope       : bodyScope.graduationScope || 'whole',
            graduationScopeReasons: bodyScope.reasons,
            remainingScopeSummary : bodyScope.remainingScopeLines,
            markerRemoved         : false
        }
    }

    return {
        graduationScope       : candidate?.graduationScope === 'partial' ? 'partial' : 'whole',
        graduationScopeReasons: Array.isArray(candidate?.graduationScopeReasons) ? candidate.graduationScopeReasons : [],
        remainingScopeSummary : Array.isArray(candidate?.remainingScopeSummary) ? candidate.remainingScopeSummary : [],
        markerRemoved         : false
    }
}

/**
 * @summary Classifies one synced candidate or previously-tracked alarm Discussion against live
 * GitHub state into the reconciliation buckets.
 * @param {Object} params
 * @returns {void}
 */
function reconcileDiscussionCandidate({candidate, live, discussionsRepo, buckets}) {
    const number = candidate.number;
    const title  = live?.title || candidate.title || `Discussion #${number}`;

    if (live) {
        if (live.found === false) {
            buckets.missingOnGithub.push({number, title});
            return
        }
        if (live.closed === true) {
            buckets.closedOnGithub.push({number, title, stateReason: live.stateReason ?? null});
            return
        }
    }

    const effective = resolveEffectiveGraduationScope(candidate, live);

    if (effective.markerRemoved) {
        buckets.markerRemovedOnGithub.push({number, title});
        return
    }

    const enriched = {
        ...candidate,
        number,
        title,
        url                   : live?.url || `https://github.com/${discussionsRepo}/discussions/${number}`,
        graduationScope       : effective.graduationScope,
        graduationScopeReasons: effective.graduationScopeReasons,
        remainingScopeSummary : effective.remainingScopeSummary
    };

    if (effective.graduationScope === 'partial') {
        buckets.partialGraduations.push(enriched)
    } else {
        buckets.actionableBreaches.push(enriched)
    }
}

/**
 * @summary Closes any pre-existing duplicate standing alarm issues pointing at the surviving alarm.
 * @param {Object} params
 * @returns {Promise<void>}
 */
async function closeDuplicateAlarms({issueStore, duplicateAlarms, commentBuilder, writesExecuted}) {
    for (const dup of duplicateAlarms) {
        await issueStore.commentOnAlarm(dup.number, {body: commentBuilder(dup.number)});
        writesExecuted.push({action: 'comment', issueNumber: dup.number});
        await issueStore.closeAlarm(dup.number, {stateReason: 'not_planned'});
        writesExecuted.push({action: 'close', issueNumber: dup.number})
    }
}

/**
 * @summary Executes open-or-update writes for a breach (or `forceBreach`) when not in `dryRun`.
 * @param {Object} params
 * @returns {Promise<Number|null>} Surviving standing alarm issue number.
 */
async function applyBreachWrites({
    issueStore,
    primaryAlarm,
    duplicateAlarms,
    alarmTitle,
    alarmBody,
    alarmLabels,
    dryRun,
    writesExecuted
}) {
    let standingAlarmNumber = primaryAlarm?.number ?? null;

    if (dryRun) return standingAlarmNumber;

    if (!primaryAlarm) {
        const created = await issueStore.createAlarm({title: alarmTitle, body: alarmBody, labels: alarmLabels});
        standingAlarmNumber = created?.number ?? null;
        writesExecuted.push({action: 'open', issueNumber: standingAlarmNumber})
    } else {
        await issueStore.updateAlarm(primaryAlarm.number, {title: alarmTitle, body: alarmBody});
        writesExecuted.push({action: 'update', issueNumber: primaryAlarm.number})
    }

    await closeDuplicateAlarms({
        issueStore,
        duplicateAlarms,
        commentBuilder: () => `Closing duplicate standing alarm; canonical standing alarm is #${standingAlarmNumber}.`,
        writesExecuted
    });

    return standingAlarmNumber
}

/**
 * @summary Executes recovery comment + close writes when not in `dryRun`.
 * @param {Object} params
 * @returns {Promise<void>}
 */
async function applyRecoveryWrites({
    issueStore,
    primaryAlarm,
    duplicateAlarms,
    recoveryComment,
    duplicateReason,
    dryRun,
    writesExecuted
}) {
    if (dryRun || !primaryAlarm) return;

    await issueStore.commentOnAlarm(primaryAlarm.number, {body: recoveryComment});
    writesExecuted.push({action: 'comment', issueNumber: primaryAlarm.number});
    await issueStore.closeAlarm(primaryAlarm.number, {stateReason: 'completed'});
    writesExecuted.push({action: 'close', issueNumber: primaryAlarm.number});

    await closeDuplicateAlarms({
        issueStore,
        duplicateAlarms,
        commentBuilder: () => `Closing duplicate standing alarm ${duplicateReason} (canonical alarm: #${primaryAlarm.number}).`,
        writesExecuted
    })
}

/**
 * @summary Evaluates an audit report against live GitHub Discussion states and maintains exactly
 * one standing alarm issue idempotently. Pure wrt GitHub I/O via injectable `issueStore` and
 * `fetchLiveDiscussionStates`.
 *
 * @param {Object} params
 * @param {Object} params.auditResult Output of `audit-discussion-lifecycle.mjs --json` (`{scanned, candidates, snapshot}`).
 * @param {Object} [params.options={}] Watchdog configuration and drill/dry-run switches.
 * @param {Object} [params.deps={}] Injectable `issueStore` and `fetchLiveDiscussionStates`.
 * @returns {Promise<Object>}
 */
async function evaluateWatchdog({auditResult, options = {}, deps = {}}) {
    const
        discussionsTarget   = parseRepoCoordinate(options.discussionsRepo || DEFAULT_DISCUSSIONS_REPO, 'discussionsRepo'),
        alarmTarget         = parseRepoCoordinate(options.alarmRepo || DEFAULT_ALARM_REPO, 'alarmRepo'),
        alarmTitle          = String(options.alarmTitle || DEFAULT_ALARM_TITLE).trim(),
        alarmLabels         = Array.isArray(options.alarmLabels) ? [...options.alarmLabels] : [...DEFAULT_ALARM_LABELS],
        maxSnapshotAgeHours = parsePositiveNumberStrict(options.maxSnapshotAgeHours ?? DEFAULT_MAX_SNAPSHOT_AGE_HOURS, 'maxSnapshotAgeHours'),
        forceBreach         = Boolean(options.forceBreach),
        forceRecovery       = Boolean(options.forceRecovery),
        dryRun              = Boolean(options.dryRun),
        verifyLive          = options.verifyLive !== false,
        now                 = options.now instanceof Date ? options.now : new Date(options.now || Date.now()),
        evaluatedAt         = now.toISOString(),
        {issueStore, fetchLiveDiscussionStates = null} = deps;

    if (forceBreach && forceRecovery) {
        throw new Error('discussionLifecycleWatchdog: forceBreach and forceRecovery cannot both be true')
    }

    if (!issueStore || typeof issueStore.listOpenAlarms !== 'function') {
        throw new Error('discussionLifecycleWatchdog: issueStore with listOpenAlarms is required')
    }

    const candidates        = Array.isArray(auditResult?.candidates) ? auditResult.candidates : [];
    const snapshotFreshness = formatSnapshotFreshness(auditResult?.snapshot, maxSnapshotAgeHours);
    const advisoryCounts    = countAdvisoryCandidates(candidates);
    const rawGraduatedOpen  = candidates.filter(candidate => candidate?.kind === 'graduated-open');

    const matchingAlarms = (await issueStore.listOpenAlarms())
        .filter(issue => isStandingAlarmIssue(issue, alarmTitle))
        .sort((a, b) => Number(a.number || 0) - Number(b.number || 0));
    const primaryAlarm    = matchingAlarms[0] || null;
    const duplicateAlarms = matchingAlarms.slice(1);
    const alarmMeta       = parseAlarmMarker(primaryAlarm?.body);
    const writesExecuted  = [];

    const buildOutcome = overrides => ({
        plannedAction      : 'noop',
        dryRun,
        alarmRepo          : alarmTarget.fullName,
        discussionsRepo    : discussionsTarget.fullName,
        standingAlarmNumber: primaryAlarm?.number ?? null,
        duplicateNumbers   : duplicateAlarms.map(item => item.number),
        actionableBreaches : [],
        partialGraduations : [],
        closedOnGithub     : [],
        advisoryCounts,
        snapshotFreshness,
        liveVerification   : {status: 'not-needed', checkedCount: 0, summary: ''},
        alarmBody          : null,
        recoveryComment    : null,
        writesExecuted,
        ...overrides
    });

    if (forceRecovery) {
        const recoveryComment = renderRecoveryComment({
            snapshotFreshness,
            forceRecovery     : true,
            closedOnGithub    : [],
            partialGraduations: [],
            advisoryCounts,
            evaluatedAt
        });

        await applyRecoveryWrites({
            issueStore,
            primaryAlarm,
            duplicateAlarms,
            recoveryComment,
            duplicateReason: 'during `forceRecovery`',
            dryRun,
            writesExecuted
        });

        return buildOutcome({
            plannedAction   : primaryAlarm ? 'close' : 'noop',
            liveVerification: {status: 'skipped-drill', checkedCount: 0, summary: 'Skipped (explicit forceRecovery drill).'},
            recoveryComment : primaryAlarm ? recoveryComment : null
        })
    }

    if (forceBreach) {
        const liveVerification = {status: 'skipped-drill', checkedCount: 0, summary: 'Skipped (explicit forceBreach drill).'};
        const alarmBody        = renderAlarmBody({
            actionableBreaches: [],
            partialGraduations: [],
            closedOnGithub    : [],
            advisoryCounts,
            snapshotFreshness,
            discussionsRepo   : discussionsTarget.fullName,
            liveVerification,
            drill             : true,
            evaluatedAt
        });
        const standingAlarmNumber = await applyBreachWrites({
            issueStore,
            primaryAlarm,
            duplicateAlarms,
            alarmTitle,
            alarmBody,
            alarmLabels,
            dryRun,
            writesExecuted
        });

        return buildOutcome({
            plannedAction: primaryAlarm ? 'update' : 'open',
            standingAlarmNumber,
            liveVerification,
            alarmBody
        })
    }

    const numbersToVerify = [...new Set([
        ...rawGraduatedOpen.map(item => item.number),
        ...alarmMeta.tracked
    ].filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);

    let liveStates       = null;
    let liveVerification = {
        status      : verifyLive ? 'not-needed' : 'skipped-fixture',
        checkedCount: 0,
        summary     : verifyLive
            ? 'No graduated-open candidates or tracked alarm discussions required live lookup.'
            : 'Skipped (offline fixture evaluation).'
    };

    if (verifyLive && numbersToVerify.length > 0) {
        if (typeof fetchLiveDiscussionStates !== 'function') {
            liveVerification = {
                status      : 'error',
                checkedCount: 0,
                error       : 'no live Discussion state verifier configured',
                summary     : 'UNAVAILABLE — no live Discussion state verifier configured.'
            }
        } else {
            try {
                const rawResult = await fetchLiveDiscussionStates(numbersToVerify, {
                    owner: discussionsTarget.owner,
                    repo : discussionsTarget.repo
                });
                liveStates = rawResult instanceof Map
                    ? rawResult
                    : new Map(Object.entries(rawResult || {}).map(([key, value]) => [Number(key), value]));
                liveVerification = {
                    status      : 'verified',
                    checkedCount: numbersToVerify.length,
                    summary     : `Verified ${numbersToVerify.length} Discussion(s) live against ${discussionsTarget.fullName}.`
                }
            } catch (error) {
                liveVerification = {
                    status      : 'error',
                    checkedCount: 0,
                    error       : error.message,
                    summary     : `UNAVAILABLE — live verification failed (${error.message}).`
                }
            }
        }
    }

    if (liveVerification.status === 'error') {
        return buildOutcome({
            plannedAction    : primaryAlarm ? 'hold-unverified' : 'noop-unverified',
            unverifiedNumbers: numbersToVerify,
            liveVerification
        })
    }

    const buckets = {
        actionableBreaches   : [],
        partialGraduations   : [],
        closedOnGithub       : [],
        missingOnGithub      : [],
        markerRemovedOnGithub: []
    };
    const seenNumbers = new Set();

    for (const candidate of rawGraduatedOpen) {
        seenNumbers.add(candidate.number);
        reconcileDiscussionCandidate({
            candidate,
            live           : liveStates?.get(candidate.number) ?? null,
            discussionsRepo: discussionsTarget.fullName,
            buckets
        })
    }

    if (liveStates) {
        for (const trackedNumber of alarmMeta.tracked) {
            if (seenNumbers.has(trackedNumber)) continue;
            const live = liveStates.get(trackedNumber) ?? {found: false, closed: false, number: trackedNumber};
            reconcileDiscussionCandidate({
                candidate      : {number: trackedNumber, ageDays: null},
                live,
                discussionsRepo: discussionsTarget.fullName,
                buckets
            })
        }
    }

    buckets.actionableBreaches.sort((a, b) => Number(a.number || 0) - Number(b.number || 0));
    buckets.partialGraduations.sort((a, b) => Number(a.number || 0) - Number(b.number || 0));

    if (buckets.actionableBreaches.length > 0) {
        const alarmBody = renderAlarmBody({
            actionableBreaches: buckets.actionableBreaches,
            partialGraduations: buckets.partialGraduations,
            closedOnGithub    : buckets.closedOnGithub,
            advisoryCounts,
            snapshotFreshness,
            discussionsRepo   : discussionsTarget.fullName,
            liveVerification,
            drill             : false,
            evaluatedAt
        });
        const standingAlarmNumber = await applyBreachWrites({
            issueStore,
            primaryAlarm,
            duplicateAlarms,
            alarmTitle,
            alarmBody,
            alarmLabels,
            dryRun,
            writesExecuted
        });

        return buildOutcome({
            plannedAction: primaryAlarm ? 'update' : 'open',
            standingAlarmNumber,
            ...buckets,
            liveVerification,
            alarmBody
        })
    }

    if (primaryAlarm) {
        const recoveryComment = renderRecoveryComment({
            snapshotFreshness,
            forceRecovery     : false,
            closedOnGithub    : buckets.closedOnGithub,
            partialGraduations: buckets.partialGraduations,
            advisoryCounts,
            evaluatedAt
        });

        await applyRecoveryWrites({
            issueStore,
            primaryAlarm,
            duplicateAlarms,
            recoveryComment,
            duplicateReason: 'on recovery',
            dryRun,
            writesExecuted
        });

        return buildOutcome({
            plannedAction: 'close',
            ...buckets,
            liveVerification,
            recoveryComment
        })
    }

    return buildOutcome({
        plannedAction      : 'noop',
        standingAlarmNumber: null,
        duplicateNumbers   : [],
        ...buckets,
        liveVerification
    })
}

/**
 * @summary Formats a concise human-readable CLI summary of the watchdog decision, including
 * planned body/comment output when running in `--dry-run`.
 * @param {Object} result Output of {@link evaluateWatchdog}.
 * @returns {String}
 */
function formatWatchdogSummary(result) {
    const lines = [
        `[discussion-lifecycle-watchdog] action=${result.plannedAction} dryRun=${result.dryRun}` +
        ` alarmRepo=${result.alarmRepo} discussionsRepo=${result.discussionsRepo}` +
        (result.standingAlarmNumber ? ` alarm=#${result.standingAlarmNumber}` : ''),
        `[discussion-lifecycle-watchdog] snapshot: ${result.snapshotFreshness.summaryLine}`,
        `[discussion-lifecycle-watchdog] live-verify: ${result.liveVerification.summary}`,
        `[discussion-lifecycle-watchdog] counts: actionable=${result.actionableBreaches.length}` +
        ` partial=${result.partialGraduations.length}` +
        ` closedOnGithub=${result.closedOnGithub.length}` +
        ` resolvedOnlyReview=${result.advisoryCounts['resolved-only-review'] || 0}` +
        ` staleOpen=${result.advisoryCounts['stale-open'] || 0}` +
        ` writesExecuted=${result.writesExecuted.length}`
    ];

    if (result.dryRun && result.alarmBody) {
        lines.push('', '--- Planned Standing Alarm Body (dry-run; nothing written) ---', result.alarmBody.trimEnd())
    }

    if (result.dryRun && result.recoveryComment) {
        lines.push('', '--- Planned Recovery Comment (dry-run; nothing written) ---', result.recoveryComment.trimEnd())
    }

    return `${lines.join('\n')}\n`
}

/**
 * @summary Creates the Commander parser for the watchdog CLI.
 * @param {Object} [options={}]
 * @param {Object} [options.env=process.env] Environment map for workflow input defaults.
 * @param {Boolean} [options.silent=false] Suppress Commander output (for tests).
 * @returns {Command}
 */
function createArgParser({env = process.env, silent = false} = {}) {
    const
        defaultMaxSnapshotAgeHours = parseOptionalPositiveNumberEnv(env.MAX_SNAPSHOT_AGE_HOURS, DEFAULT_MAX_SNAPSHOT_AGE_HOURS, 'MAX_SNAPSHOT_AGE_HOURS'),
        defaultForceBreach         = parseOptionalBooleanEnv(env.FORCE_BREACH, false, 'FORCE_BREACH'),
        defaultForceRecovery       = parseOptionalBooleanEnv(env.FORCE_RECOVERY, false, 'FORCE_RECOVERY'),
        defaultDryRun              = parseOptionalBooleanEnv(env.DRY_RUN, false, 'DRY_RUN'),
        defaultAlarmRepo           = env.GITHUB_REPOSITORY || DEFAULT_ALARM_REPO;

    const program = new Command()
        .name('node ai/scripts/diagnostics/discussionLifecycleWatchdog.mjs')
        .description('Maintain one idempotent standing alarm issue for live-verified whole-Discussion graduated-open Discussions.')
        .exitOverride()
        .allowExcessArguments(false)
        .option('--audit-json <path>', 'Path to JSON output from audit-discussion-lifecycle.mjs --json.')
        .option('--discussions-dir <path>', 'Synced Discussions corpus directory to audit directly.')
        .option('--fixture <path>', 'JSON fixture file to audit directly (skips live GitHub verification by default).')
        .option('--discussions-repo <owner/repo>', 'Repository that owns the audited Discussions.', DEFAULT_DISCUSSIONS_REPO)
        .option('--alarm-repo <owner/repo>', 'Repository where the standing alarm issue is maintained.', defaultAlarmRepo)
        .option('--repo <owner/repo>', 'Alias for --alarm-repo.')
        .option('--alarm-title <title>', 'Standing alarm issue title.', DEFAULT_ALARM_TITLE)
        .option('--max-snapshot-age-hours <hours>', 'Snapshot age bound in hours.', parseCliPositiveNumber, defaultMaxSnapshotAgeHours)
        .option('--stale-days <days>', 'Open-discussion stale threshold when auditing directly.', parseCliPositiveNumber, DEFAULT_STALE_DAYS)
        .option('--today <date>', 'Reference timestamp for audit and reporting.', parseCliDate, new Date())
        .option('--force-breach', 'Drill: force a breach to open or update the standing alarm.', defaultForceBreach)
        .option('--force-recovery', 'Drill: force recovery to close any open standing alarm.', defaultForceRecovery)
        .option('--dry-run', 'Print planned actions without writing anything to GitHub.', defaultDryRun)
        .option('--json', 'Emit the watchdog result as JSON.', false)
        .option('--self-test', 'Run deterministic offline watchdog self-test.', false);

    if (silent) {
        program.configureOutput({writeErr: () => {}, writeOut: () => {}})
    }

    return program
}

/**
 * @summary Parses CLI arguments + env defaults and validates mutual exclusions loudly.
 * @param {String[]} argv CLI arguments (without node/script).
 * @param {Object} [options={}]
 * @returns {Object}
 */
function parseArgs(argv, {env = process.env, silent = false} = {}) {
    const program = createArgParser({env, silent});

    program.parse(argv, {from: 'user'});

    const opts      = program.opts();
    const alarmRepo = parseRepoCoordinate(opts.repo || opts.alarmRepo, 'alarmRepo').fullName;
    const discRepo  = parseRepoCoordinate(opts.discussionsRepo, 'discussionsRepo').fullName;

    if (opts.forceBreach && opts.forceRecovery) {
        throw new Error('discussionLifecycleWatchdog: --force-breach and --force-recovery are mutually exclusive')
    }

    if ([opts.auditJson, opts.discussionsDir, opts.fixture].filter(Boolean).length > 1) {
        throw new Error('discussionLifecycleWatchdog: specify at most one of --audit-json, --discussions-dir, or --fixture')
    }

    return {
        alarmRepo,
        alarmTitle         : opts.alarmTitle,
        auditJson          : opts.auditJson ? path.resolve(opts.auditJson) : null,
        discussionsDir     : opts.discussionsDir ? path.resolve(opts.discussionsDir) : null,
        discussionsRepo    : discRepo,
        dryRun             : opts.dryRun,
        fixture            : opts.fixture ? path.resolve(opts.fixture) : null,
        forceBreach        : opts.forceBreach,
        forceRecovery      : opts.forceRecovery,
        json               : opts.json,
        maxSnapshotAgeHours: opts.maxSnapshotAgeHours,
        now                : opts.today,
        selfTest           : opts.selfTest,
        staleDays          : opts.staleDays
    }
}

/**
 * @summary Loads or produces the audit report consumed by the watchdog CLI.
 * @param {Object} options Parsed CLI options from {@link parseArgs}.
 * @returns {Promise<Object>}
 */
async function loadAuditResult(options) {
    if (options.auditJson) {
        return JSON.parse(await fs.readFile(options.auditJson, 'utf8'))
    }

    if (options.fixture) {
        const result = auditDiscussions(await loadFixture(options.fixture), {now: options.now, staleDays: options.staleDays});
        return {...result, snapshot: {ageHours: null, ingestedAt: null, reason: 'fixture input — not a synced snapshot', source: 'fixture'}}
    }

    if ((options.forceBreach || options.forceRecovery) && !options.discussionsDir) {
        return {scanned: 0, candidates: [], snapshot: {ageHours: null, ingestedAt: null, reason: 'forced drill without audit input', source: 'unavailable'}}
    }

    const discussionsDir = resolveDiscussionsDir({discussionsDir: options.discussionsDir});
    const result         = auditDiscussions(await loadDiscussionsFromDir(discussionsDir), {now: options.now, staleDays: options.staleDays});

    result.snapshot = await resolveSnapshotFreshness({discussionsDir, now: options.now});

    return result
}

/**
 * @summary Creates an in-memory issue store for deterministic self-tests and dry-run fixture runs.
 * @param {Object[]} [initialIssues=[]]
 * @returns {{store: Object, issues: Object[]}}
 */
function createMemoryIssueStore(initialIssues = []) {
    const issues = initialIssues.map(issue => ({...issue}));
    let   nextId = issues.reduce((max, item) => Math.max(max, Number(item.number || 0)), 100) + 1;

    const store = {
        listOpenAlarms: async () => issues.filter(item => item.state === 'open').map(item => ({...item})),
        createAlarm   : async ({title, body, labels}) => {
            const created = {number: nextId++, title, body, labels: [...(labels || [])], state: 'open', comments: []};
            issues.push(created);
            return {...created}
        },
        updateAlarm: async (number, {title, body}) => {
            const target = issues.find(item => item.number === number);
            target.title = title;
            target.body  = body;
            return {...target}
        },
        commentOnAlarm: async (number, {body}) => {
            const target = issues.find(item => item.number === number);
            target.comments = target.comments || [];
            target.comments.push(body);
            return {body}
        },
        closeAlarm: async (number, {stateReason = 'completed'} = {}) => {
            const target = issues.find(item => item.number === number);
            target.state       = 'closed';
            target.stateReason = stateReason;
            return {...target}
        }
    };

    return {store, issues}
}

/**
 * @summary Deterministic offline self-test exercising breach, idempotent update, partial-track
 * filtering, live-closed suppression, unknown snapshot age, dry-run zero-writes, and recovery.
 * @returns {Promise<void>}
 */
async function runSelfTest() {
    const {store, issues} = createMemoryIssueStore();
    const now             = new Date('2027-01-02T12:00:00Z');
    const wholeAudit      = {
        scanned   : 3,
        snapshot  : {ageHours: null, ingestedAt: null, reason: 'no git history', source: 'unavailable'},
        candidates: [
            {number: 101, title: 'Whole graduation', kind: 'graduated-open', graduationScope: 'whole', ageDays: 4},
            {number: 102, title: 'Partial graduation', kind: 'graduated-open', graduationScope: 'partial', graduationScopeReasons: ['graduation-line:partial-qualifier'], remainingScopeSummary: ['Track 2 keeps this Discussion open.'], ageDays: 5},
            {number: 103, title: 'Stale advisory', kind: 'stale-open', ageDays: 120}
        ]
    };
    const fetchLiveOpen = async () => new Map([
        [101, {found: true, number: 101, title: 'Whole graduation', closed: false, body: '[GRADUATED_TO_TICKET: #500]'}],
        [102, {found: true, number: 102, title: 'Partial graduation', closed: false, body: '[GRADUATED_TO_TICKET: #501] Track 1 only. Track 2 keeps this Discussion open.'}]
    ]);

    const dry = await evaluateWatchdog({auditResult: wholeAudit, options: {dryRun: true, now}, deps: {issueStore: store, fetchLiveDiscussionStates: fetchLiveOpen}});
    if (dry.plannedAction !== 'open' || dry.writesExecuted.length !== 0 || issues.length !== 0) {
        throw new Error('Self-test failed: dry-run mutated store')
    }

    const first  = await evaluateWatchdog({auditResult: wholeAudit, options: {now}, deps: {issueStore: store, fetchLiveDiscussionStates: fetchLiveOpen}});
    const second = await evaluateWatchdog({auditResult: wholeAudit, options: {now}, deps: {issueStore: store, fetchLiveDiscussionStates: fetchLiveOpen}});

    if (first.plannedAction !== 'open' || second.plannedAction !== 'update' || issues.filter(i => i.state === 'open').length !== 1) {
        throw new Error('Self-test failed: standing alarm idempotency broken')
    }
    if (!first.alarmBody.includes('UNKNOWN') || first.actionableBreaches.map(b => b.number).join(',') !== '101') {
        throw new Error('Self-test failed: snapshot UNKNOWN or partial-graduation filtering failed')
    }

    const recovery = await evaluateWatchdog({
        auditResult: wholeAudit,
        options    : {now},
        deps       : {
            issueStore               : store,
            fetchLiveDiscussionStates: async () => new Map([
                [101, {found: true, number: 101, title: 'Whole graduation', closed: true, stateReason: 'RESOLVED'}],
                [102, {found: true, number: 102, title: 'Partial graduation', closed: false, body: '[GRADUATED_TO_TICKET: #501] Track 1 only.'}]
            ])
        }
    });

    if (recovery.plannedAction !== 'close' || issues.filter(i => i.state === 'open').length !== 0) {
        throw new Error('Self-test failed: recovery did not close standing alarm')
    }

    console.log('[discussion-lifecycle-watchdog] self-test PASS')
}

/**
 * @summary CLI entrypoint.
 * @returns {Promise<void>}
 */
async function main() {
    let options;

    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        if (error.code === 'commander.helpDisplayed') return;
        throw error
    }

    if (options.selfTest) {
        await runSelfTest();
        return
    }

    const auditResult = await loadAuditResult(options);
    const alarmTarget = parseRepoCoordinate(options.alarmRepo, 'alarmRepo');
    const token       = process.env.GITHUB_TOKEN || '';
    const verifyLive  = !options.fixture;
    const issueStore  = options.fixture && options.dryRun && !token
        ? createMemoryIssueStore().store
        : createGithubIssueAlarmStore({owner: alarmTarget.owner, repo: alarmTarget.repo, token});

    const result = await evaluateWatchdog({
        auditResult,
        options: {
            alarmRepo          : options.alarmRepo,
            alarmTitle         : options.alarmTitle,
            discussionsRepo    : options.discussionsRepo,
            dryRun             : options.dryRun,
            forceBreach        : options.forceBreach,
            forceRecovery      : options.forceRecovery,
            maxSnapshotAgeHours: options.maxSnapshotAgeHours,
            now                : options.now,
            verifyLive
        },
        deps: {
            issueStore,
            fetchLiveDiscussionStates: verifyLive ? createGithubGraphqlDiscussionStateFetcher({token}) : null
        }
    });

    console.log(options.json ? JSON.stringify(result, null, 2) : formatWatchdogSummary(result))
}

if (isEntryModule(import.meta.url)) {
    main().catch(error => {
        if (error.code?.startsWith('commander.')) process.exit(1);
        console.error(`[discussion-lifecycle-watchdog] ERROR: ${error.message}`);
        process.exit(1)
    })
}

export {
    ALARM_MARKER_RE,
    ALARM_MARKER_TAG,
    DEFAULT_ALARM_LABELS,
    DEFAULT_ALARM_REPO,
    DEFAULT_ALARM_TITLE,
    DEFAULT_DISCUSSIONS_REPO,
    buildAlarmMarker,
    buildLiveDiscussionStatesQuery,
    createGithubGraphqlDiscussionStateFetcher,
    createGithubIssueAlarmStore,
    createMemoryIssueStore,
    evaluateWatchdog,
    formatSnapshotFreshness,
    formatWatchdogSummary,
    isStandingAlarmIssue,
    parseAlarmMarker,
    parseArgs,
    parseOptionalBooleanEnv,
    parseOptionalPositiveNumberEnv,
    parsePositiveNumberStrict,
    parseRepoCoordinate,
    renderAlarmBody,
    renderRecoveryComment,
    runSelfTest
};
