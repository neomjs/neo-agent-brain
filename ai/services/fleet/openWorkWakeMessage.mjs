/**
 * @module ai/services/fleet/openWorkWakeMessage
 * @summary The open-work wake's contract between the Fleet producer and the plane: the action kinds, the bounded
 * observation the producer submits, and the message the plane composes from it. Pure: no I/O, no Neo imports.
 *
 * The producer runs host-side and decides which wakes to send. The plane decides what a wake says and sends it as
 * `@system`. The observation is made of tokens, never text: a repository, a number, a head, a kind, an episode, a
 * recipient, for `repair-ci` check names, for `unblocked` the issue the merge unblocked, and for `holder-unreachable`
 * and `holder-silent` the holder they escalate. The plane composes the subject and body from them, so no caller puts
 * free text under the system sender.
 */

/**
 * @summary Each action kind's reason: the only prose in a wake besides its fixed frame. The keys are the kinds.
 * @member {Object<String,String>} OPEN_WORK_WAKE_REASONS
 */
export const OPEN_WORK_WAKE_REASONS = Object.freeze({
    'repair-ci'                 : 'CI is red on your head',
    'address-changes'           : 'changes are requested on your head',
    rebase                      : 'your approved head has conflicts to rebase',
    review                      : 'your review is due on the current head',
    'route-review'              : 'no check holds your head: settle what its reviewers left open, then mark a draft ready and request a reviewer',
    'await-prerequisite'        : 'your approved head closes an issue that is still blocked, so it waits off the merge',
    'triage-outside'            : 'an untouched outside contributor pull request has finished CI',
    'approve-runs'              : 'an outside contributor pull request has workflow runs awaiting approval',
    'respond-comment'           : 'an outside comment on the pull request awaits a reply',
    'external-issue-reply'      : 'a new reply on an enrolled external issue',
    'post-merge'                : 'your pull request was merged',
    unblocked                   : 'a merge unblocked your ticket',
    closeout                    : 'every sub of this issue is closed: close it, or file the missing subs',
    unowned                     : "no seat owns this pull request's next action",
    'holder-unreachable'        : "the seat holding this pull request's next action has no deliverable wake route",
    'holder-silent'             : "the seat holding this pull request's next action was asked and has not acted",
    'host-disk-pressure'        : 'host disk free space fell below the configured threshold',
    'deployment-update'         : 'running components have been behind dev for at least a day',
    'host-disk-pressure-summary': 'host disk pressure includes asleep seats or shared hotspots'
});

/**
 * @summary What an escalation asks of its rotation seat, which holds nothing on the pull request itself.
 * @member {Object<String,String>} ESCALATION_ASKS
 * @private
 */
const ESCALATION_ASKS = Object.freeze({
    unowned             : 'No seat is named as its author: route the next action to a seat, or take it yourself.',
    'holder-unreachable': "The holder's own wake waits for its route: reach the holder another way, or take the action yourself.",
    'holder-silent'     : "The holder was asked hours ago: reach the holder another way, or take the action yourself."
});

/**
 * @summary The escalations that name the holder they escalate.
 * @member {Set<String>} OPEN_WORK_HOLDER_KINDS
 */
export const OPEN_WORK_HOLDER_KINDS = new Set(['holder-unreachable', 'holder-silent']);

/**
 * @summary Routine community review kinds permitted to carry a `requestReviewer` relay token.
 * @member {Set<String>} OPEN_WORK_REQUEST_REVIEWER_KINDS
 */
export const OPEN_WORK_REQUEST_REVIEWER_KINDS = new Set(['triage-outside', 'review']);

/**
 * @summary The kinds that ask for something only an open pull request can use, so a merge settles them. Not here:
 * `respond-comment`, whose reply is still owed, and what a merge itself asks for (`post-merge`, `unblocked`).
 * @member {Set<String>} OPEN_WORK_SETTLED_BY_MERGE_KINDS
 */
export const OPEN_WORK_SETTLED_BY_MERGE_KINDS = new Set([
    'address-changes', 'approve-runs', 'await-prerequisite', 'holder-silent', 'holder-unreachable', 'rebase', 'repair-ci',
    'review', 'route-review', 'triage-outside', 'unowned'
]);

/** @summary Closed diagnostic vocabulary for the producer reads that did not establish complete coverage. */
export const OPEN_WORK_CI_INCOMPLETE_READS = Object.freeze([
    'comments', 'reviews', 'review-requests', 'commits', 'check-suites', 'checks', 'legacy-coverage'
]);

const
    // GitHub's own limits: an owner of at most 39 characters, a name of at most 100
    REPO          = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/,
    ISSUE         = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}#[1-9]\d{0,9}$/,
    OID           = /^[0-9a-f]{40}$/,
    ISSUE_COMMENT = /^issuecomment-[1-9]\d{0,19}$/,
    EVIDENCE_KEY  = /^[0-9a-f]{64}$/,
    INSTANT       = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/,
    IDENTITY      = /^@[A-Za-z0-9._-]{1,100}$/,
    // One printable line: no control character, line breaks and tabs included
    PRINTABLE          = /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u,
    MAX_CHECKS         = 50,
    MAX_CHECK_LEN      = 120,
    HOST_DISK_NOTE_CORE = 'fleet-host disk-pressure dropped below threshold: asleep seats or shared hotspots need attention';

/**
 * @summary Shared token-length and array-size bounds for `host-disk-pressure` and `host-disk-pressure-summary` observations.
 * Producer and plane validator share this single table so oversized optional details are omitted explicitly rather than failing validation.
 * @member {Object} HOST_DISK_LIMITS
 */
export const HOST_DISK_LIMITS = Object.freeze({
    maxFolders        : 5,
    maxFolderNameLen  : 160,
    maxWorktrees      : 20,
    maxRepoLen        : 80,
    maxWorktreePathLen: 200,
    maxBranchLen      : 120,
    maxHotspots       : 10,
    maxHotspotNameLen : 120,
    maxSeats          : 50
});

/**
 * @summary Formats a byte count into a compact human-readable GiB/MiB string.
 * @param {Number} bytes Non-negative byte count.
 * @returns {String}
 * @private
 */
const
    BYTES_PER_KIB = 1024,
    BYTES_PER_MIB = 1024 * 1024,
    BYTES_PER_GIB = 1024 * 1024 * 1024;

function formatBytes(bytes) {
    if (bytes >= BYTES_PER_GIB) return `${(bytes / BYTES_PER_GIB).toFixed(1)} GiB`;
    if (bytes >= BYTES_PER_MIB) return `${(bytes / BYTES_PER_MIB).toFixed(1)} MiB`;
    if (bytes >= BYTES_PER_KIB) return `${(bytes / BYTES_PER_KIB).toFixed(1)} KiB`;
    return `${bytes} B`
}

/** @summary Checks a non-negative safe integer byte count. */
function isSafeBytes(value) {
    return Number.isSafeInteger(value) && value >= 0
}

/** @summary Checks a dense array bounded to at most `max` elements. */
function isDenseArray(value, max) {
    return Array.isArray(value) && value.length <= max && Object.keys(value).length === value.length
}

/**
 * @summary Checks a printable single-line string within `[1, maxLen]` for bounded host-disk token fields.
 * @param {*} value Candidate token string.
 * @param {Number} maxLen Maximum allowed character length.
 * @returns {Boolean}
 */
export function isBoundedDiskToken(value, maxLen) {
    return typeof value === 'string' && value.length >= 1 && value.length <= maxLen && PRINTABLE.test(value)
}

/** @summary Checks a valid ISO UTC instant token. */
export function isIsoInstantToken(value) {
    return typeof value === 'string' && INSTANT.test(value)
}

/**
 * @summary Validates a bounded per-seat `host-disk-pressure` token payload.
 * @param {*} value Candidate `hostDisk` object.
 * @returns {Boolean}
 */
export function isHostDiskPayload(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;

    const allowed = [
        'freeBytes', 'thresholdBytes', 'seatBytes', 'sharedBytes', 'apfsClonesPossible',
        'topFolders', 'omittedFolders', 'extraWorktrees', 'omittedWorktrees'
    ];
    if (!Object.keys(value).every(k => allowed.includes(k)) || !allowed.every(k => Object.hasOwn(value, k))) return false;
    if (!isSafeBytes(value.freeBytes) || !Number.isSafeInteger(value.thresholdBytes) || value.thresholdBytes < 1) return false;
    if (!isSafeBytes(value.seatBytes)) return false;
    if (value.sharedBytes !== null && !isSafeBytes(value.sharedBytes)) return false;
    if (typeof value.apfsClonesPossible !== 'boolean') return false;
    if (!isDenseArray(value.topFolders, HOST_DISK_LIMITS.maxFolders)) return false;
    if (!Number.isSafeInteger(value.omittedFolders) || value.omittedFolders < 0) return false;
    if (!isDenseArray(value.extraWorktrees, HOST_DISK_LIMITS.maxWorktrees)) return false;
    if (!Number.isSafeInteger(value.omittedWorktrees) || value.omittedWorktrees < 0) return false;

    for (const folder of value.topFolders) {
        if (!folder || typeof folder !== 'object' || Array.isArray(folder)) return false;
        const keys = ['name', 'bytes', 'modifiedAt'];
        if (!Object.keys(folder).every(k => keys.includes(k)) || !keys.every(k => Object.hasOwn(folder, k))) return false;
        if (!isBoundedDiskToken(folder.name, HOST_DISK_LIMITS.maxFolderNameLen) || !isSafeBytes(folder.bytes) || !isIsoInstantToken(folder.modifiedAt)) return false
    }

    for (const wt of value.extraWorktrees) {
        if (!wt || typeof wt !== 'object' || Array.isArray(wt)) return false;
        const keys = ['repo', 'path', 'branch', 'prunable'];
        if (!Object.keys(wt).every(k => keys.includes(k)) || !keys.every(k => Object.hasOwn(wt, k))) return false;
        if (!isBoundedDiskToken(wt.repo, HOST_DISK_LIMITS.maxRepoLen) || !isBoundedDiskToken(wt.path, HOST_DISK_LIMITS.maxWorktreePathLen)) return false;
        if (wt.branch !== null && !isBoundedDiskToken(wt.branch, HOST_DISK_LIMITS.maxBranchLen)) return false;
        if (typeof wt.prunable !== 'boolean') return false
    }

    return true
}

/**
 * @summary Validates a bounded `host-disk-pressure-summary` token payload.
 * @param {*} value Candidate `hostDiskSummary` object.
 * @returns {Boolean}
 */
export function isHostDiskSummaryPayload(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;

    const allowed = [
        'state', 'freeBytes', 'thresholdBytes', 'apfsClonesPossible',
        'wokenSeats', 'asleepSeats', 'sharedHotspots', 'omittedHotspots'
    ];
    if (!Object.keys(value).every(k => allowed.includes(k)) || !allowed.every(k => Object.hasOwn(value, k))) return false;
    if (!['opened', 'recovered'].includes(value.state)) return false;
    if (!isSafeBytes(value.freeBytes) || !Number.isSafeInteger(value.thresholdBytes) || value.thresholdBytes < 1) return false;
    if (typeof value.apfsClonesPossible !== 'boolean') return false;
    if (!isDenseArray(value.wokenSeats, HOST_DISK_LIMITS.maxSeats) || value.wokenSeats.some(s => typeof s !== 'string' || !IDENTITY.test(s))) return false;
    if (!isDenseArray(value.asleepSeats, HOST_DISK_LIMITS.maxSeats)) return false;
    if (!isDenseArray(value.sharedHotspots, HOST_DISK_LIMITS.maxHotspots)) return false;
    if (!Number.isSafeInteger(value.omittedHotspots) || value.omittedHotspots < 0) return false;

    for (const item of value.asleepSeats) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
        const keys = ['seat', 'seatBytes', 'sharedBytes', 'extraWorktreeCount'];
        if (!Object.keys(item).every(k => keys.includes(k)) || !keys.every(k => Object.hasOwn(item, k))) return false;
        if (typeof item.seat !== 'string' || !IDENTITY.test(item.seat) || !isSafeBytes(item.seatBytes)) return false;
        if (item.sharedBytes !== null && !isSafeBytes(item.sharedBytes)) return false;
        if (!Number.isSafeInteger(item.extraWorktreeCount) || item.extraWorktreeCount < 0) return false
    }

    for (const hotspot of value.sharedHotspots) {
        if (!hotspot || typeof hotspot !== 'object' || Array.isArray(hotspot)) return false;
        const keys = ['name', 'bytes', 'modifiedAt'];
        if (!Object.keys(hotspot).every(k => keys.includes(k)) || !keys.every(k => Object.hasOwn(hotspot, k))) return false;
        if (!isBoundedDiskToken(hotspot.name, HOST_DISK_LIMITS.maxHotspotNameLen) || !isSafeBytes(hotspot.bytes) || !isIsoInstantToken(hotspot.modifiedAt)) return false
    }

    return true
}

/**
 * @summary Validates the bounded outside-repair state; a mechanical classification requires exact evidence.
 * @param {*} value Optional observation metadata when present.
 * @returns {Boolean}
 */
export function isOpenWorkCiRepair(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).every(key => ['evidenceKey', 'kind', 'incompleteReads'].includes(key)) &&
        Object.hasOwn(value, 'evidenceKey') && Object.hasOwn(value, 'kind') &&
        (!Object.hasOwn(value, 'incompleteReads') || isOpenWorkCiIncompleteReads(value.incompleteReads)) &&
        ['unclassified', 'mechanical'].includes(value.kind) &&
        (value.evidenceKey === null ? value.kind === 'unclassified' :
            typeof value.evidenceKey === 'string' && EVIDENCE_KEY.test(value.evidenceKey));
}

/** @summary Validates nonempty, unique diagnostic tokens, including direct-call sparse-array refusal. */
export function isOpenWorkCiIncompleteReads(reads) {
    return Array.isArray(reads) && reads.length > 0 && reads.length <= OPEN_WORK_CI_INCOMPLETE_READS.length &&
        Object.keys(reads).length === reads.length && new Set(reads).size === reads.length &&
        Array.from(reads).every(token => OPEN_WORK_CI_INCOMPLETE_READS.includes(token));
}

/** @summary Checks the existing wake display bounds without truncating or changing CI evidence. */
export function isOpenWorkFailedChecks(names) {
    return Array.isArray(names) && names.length <= MAX_CHECKS &&
        !names.some(name => typeof name !== 'string' || name.length > MAX_CHECK_LEN || !PRINTABLE.test(name));
}

/**
 * @summary The episode a merge is observed as: the producer's transition id for this pull request and head.
 * @param {Object} observation `{repo, number, head}`
 * @param {String} pulse The observing pulse, an ISO instant.
 * @returns {String}
 */
export function mergeEpisodeOf({repo, number, head}, pulse) {
    return `${repo}#${number}@${head}:merged:open->merged#${pulse}`
}

/**
 * @summary The episode of one issue a merge unblocked: the merge's own episode, then that issue. One merge that
 * unblocks two issues is two tasks.
 * @param {String} mergeEpisode The merge transition id, as {@link mergeEpisodeOf} mints it.
 * @param {String} issue The unblocked issue, `owner/name#N`.
 * @returns {String}
 */
export function unblockedEpisodeOf(mergeEpisode, issue) {
    return `${mergeEpisode}|${issue}`
}

/**
 * @summary Whether an episode is one the producer mints: the instant an open action was first observed; for
 * `post-merge` the merge transition of this observation's own pull request and head; for `unblocked` that merge
 * transition, then the issue the observation names. Nothing else passes, so the episode carries no text of its own.
 * @param {Object} observation
 * @returns {Boolean}
 * @private
 */
function validEpisode({repo, number, head, kind, episode, unblocks}) {
    if (typeof episode !== 'string') return false;
    if (kind === 'unblocked') {
        const cut = episode.lastIndexOf('|');

        return cut > 0 && episode.slice(cut + 1) === unblocks &&
            validEpisode({repo, number, head, kind: 'post-merge', episode: episode.slice(0, cut)})
    }
    if (kind === 'external-issue-reply') return ISSUE_COMMENT.test(episode);
    if (kind !== 'post-merge') return INSTANT.test(episode);

    const pulse = episode.slice(episode.lastIndexOf('#') + 1);

    return INSTANT.test(pulse) && episode === mergeEpisodeOf({repo, number, head}, pulse)
}

/** @summary Only measured local components may appear in an update reminder. */
export const UPDATE_COMPONENTS = Object.freeze(['mc-server', 'kb-server', 'fm-brain', 'fm-product', 'wake-receiver', 'host-edge']);

/**
 * @summary Bind an admission and its read receipt to the same intended peer and daily reminder.
 * @param {Object} observation
 * @returns {String}
 */
export function deploymentTaskId({to, episode, reminder}) {
    return `deployment-update:${JSON.stringify([to, episode, reminder])}`
}

/**
 * @summary Accept one bounded reading per component. Sparse arrays and extra fields carry no evidence.
 * @param {Object[]} updates
 * @returns {Boolean}
 */
function validUpdates(updates) {
    if (!Array.isArray(updates) || !updates.length || updates.length > UPDATE_COMPONENTS.length) return false;

    const seen = new Set();
    for (const row of updates) {
        if (!row || Object.keys(row).length !== 4 || !UPDATE_COMPONENTS.includes(row.component) || seen.has(row.component) ||
            typeof row.revision !== 'string' || !OID.test(row.revision) ||
            !Number.isInteger(row.behindBy) || row.behindBy < 1 || row.behindBy > 1e7 ||
            !Number.isInteger(row.ageHours) || row.ageHours < 24 || row.ageHours > 1e6) return false;
        seen.add(row.component)
    }
    return true
}

/**
 * @summary Validates the observation a producer submits, and answers it normalized, or every reason it is refused.
 * Unknown fields are the tool schema's to refuse; this checks the fields the message is composed from.
 * @param {Object} args `{repo, number, head, kind, episode, to, failedChecks, ciRepair, unblocks, holder, requestReviewer}`
 * @returns {{observation: Object|null, errors: String[]}}
 */
export function validateOpenWorkObservation(args) {
    const
        {repo, number, head, kind, episode, to, failedChecks = null, ciRepair, unblocks = null, holder = null, requestReviewer = null, hostDisk, hostDiskSummary} = args ?? {},
        errors     = [],
        isHostDisk = kind === 'host-disk-pressure' || kind === 'host-disk-pressure-summary';

    if (kind === 'deployment-update') {
        if (!validUpdates(args.updates)) errors.push('updates must contain distinct overdue deployment readings');
        if (!Number.isSafeInteger(args.reminder) || args.reminder < 0 || args.reminder > 1e6) errors.push('invalid reminder index');
        if (typeof episode !== 'string' || !Number.isFinite(Date.parse(episode)) || new Date(episode).toISOString() !== episode) errors.push('invalid deployment episode')
    } else if (Object.hasOwn(args ?? {}, 'updates') || Object.hasOwn(args ?? {}, 'reminder')) {
        errors.push('updates and reminder belong to deployment-update only')
    }

    if (isHostDisk || kind === 'deployment-update') {
        if (repo !== null) errors.push(`repo must be null for ${kind}`);
        if (number !== null) errors.push(`number must be null for ${kind}`);
        if (head !== null) errors.push(`head must be null for ${kind}`);
    } else {
        if (typeof repo !== 'string' || !REPO.test(repo)) errors.push('repo must be owner/name');
        if (!Number.isSafeInteger(number) || number < 1) errors.push('number must be a positive integer');
        if (kind === 'closeout' || kind === 'external-issue-reply') {
            if (head !== null) errors.push(`head must be null for ${kind}`);
        } else if (typeof head !== 'string' || !OID.test(head)) {
            errors.push('head must be a full 40-character lowercase commit id');
        }
    }
    if (!Object.hasOwn(OPEN_WORK_WAKE_REASONS, kind)) errors.push(`kind must be one of ${Object.keys(OPEN_WORK_WAKE_REASONS).join(', ')}`);
    if (kind === 'host-disk-pressure-summary') {
        if (to !== 'AGENT:*') errors.push('to must be AGENT:* for host-disk-pressure-summary')
    } else if (typeof to !== 'string' || !IDENTITY.test(to)) {
        errors.push('to must be one @identity')
    }
    if (kind === 'unblocked' && (typeof unblocks !== 'string' || !ISSUE.test(unblocks))) {
        errors.push('unblocks must be the unblocked issue as owner/name#N')
    } else if (kind !== 'unblocked' && unblocks !== null) {
        errors.push('unblocks belongs to unblocked only')
    }
    if (OPEN_WORK_HOLDER_KINDS.has(kind) && (typeof holder !== 'string' || !IDENTITY.test(holder) || holder === to)) {
        errors.push('holder must be the escalated holder as one @identity, never the recipient')
    } else if (!OPEN_WORK_HOLDER_KINDS.has(kind) && holder !== null) {
        errors.push('holder belongs to holder-unreachable and holder-silent only')
    }
    if (requestReviewer !== null) {
        if (!OPEN_WORK_REQUEST_REVIEWER_KINDS.has(kind)) {
            errors.push('requestReviewer belongs to triage-outside and review only')
        } else if (typeof requestReviewer !== 'string' || !IDENTITY.test(requestReviewer) || requestReviewer === to) {
            errors.push('requestReviewer must be one @identity, never the recipient')
        }
    }

    if (!errors.length && !validEpisode({repo, number, head, kind, episode, unblocks})) {
        errors.push(kind === 'post-merge'
            ? 'episode must be the merge transition of this pull request and head'
            : kind === 'unblocked'
                ? 'episode must be the merge transition of this pull request and head, then the unblocked issue'
                : kind === 'external-issue-reply'
                    ? 'episode must be a GitHub issue comment anchor'
                    : 'episode must be the ISO instant the action was first observed')
    }

    if (failedChecks !== null) {
        if (kind !== 'repair-ci') {
            errors.push('failedChecks belongs to repair-ci only')
        } else if (!isOpenWorkFailedChecks(failedChecks)) {
            errors.push(`failedChecks must be at most ${MAX_CHECKS} check names, each one printable line of 1 to ${MAX_CHECK_LEN} characters`)
        }
    }
    if (Object.hasOwn(args ?? {}, 'ciRepair')) {
        if (kind !== 'repair-ci') errors.push('ciRepair belongs to repair-ci only');
        else if (ciRepair && Object.hasOwn(ciRepair, 'incompleteReads') && !isOpenWorkCiIncompleteReads(ciRepair.incompleteReads)) {
            errors.push('ciRepair.incompleteReads must be 1 to 7 unique closed diagnostic tokens in a dense array');
        } else if (!isOpenWorkCiRepair(ciRepair)) {
            errors.push('ciRepair must contain evidenceKey (64 lowercase hex or null) and kind (unclassified or mechanical); mechanical requires a known key');
        }
    }
    if (kind === 'host-disk-pressure') {
        if (!isHostDiskPayload(hostDisk)) {
            errors.push('hostDisk must contain valid freeBytes, thresholdBytes, seatBytes, sharedBytes, apfsClonesPossible, topFolders (<=5), and extraWorktrees (<=20)')
        }
    } else if (Object.hasOwn(args ?? {}, 'hostDisk') && hostDisk !== undefined) {
        errors.push('hostDisk belongs to host-disk-pressure only')
    }
    if (kind === 'host-disk-pressure-summary') {
        if (!isHostDiskSummaryPayload(hostDiskSummary)) {
            errors.push('hostDiskSummary must contain valid state (opened|recovered), freeBytes, thresholdBytes, apfsClonesPossible, wokenSeats, asleepSeats, and sharedHotspots')
        }
    } else if (Object.hasOwn(args ?? {}, 'hostDiskSummary') && hostDiskSummary !== undefined) {
        errors.push('hostDiskSummary belongs to host-disk-pressure-summary only')
    }

    return errors.length
        ? {observation: null, errors}
        : {observation: {repo, number, head, kind, episode, to, failedChecks: kind === 'repair-ci' ? failedChecks : null,
            ...(ciRepair ? {ciRepair: {...ciRepair,
                ...(ciRepair.incompleteReads ? {incompleteReads: [...ciRepair.incompleteReads]} : {})}} : {}),
            ...(kind === 'unblocked' ? {unblocks} : {}), ...(OPEN_WORK_HOLDER_KINDS.has(kind) ? {holder} : {}),
            ...(requestReviewer !== null && OPEN_WORK_REQUEST_REVIEWER_KINDS.has(kind) ? {requestReviewer} : {}),
            ...(kind === 'deployment-update' ? {updates: args.updates.map(row => ({...row})), reminder: args.reminder} : {}),
            ...(kind === 'host-disk-pressure' ? {hostDisk: {
                ...hostDisk,
                topFolders    : hostDisk.topFolders.map(folder => ({...folder})),
                extraWorktrees: hostDisk.extraWorktrees.map(wt => ({...wt}))
            }} : {}),
            ...(kind === 'host-disk-pressure-summary' ? {hostDiskSummary: {
                ...hostDiskSummary,
                wokenSeats    : [...hostDiskSummary.wokenSeats],
                asleepSeats   : hostDiskSummary.asleepSeats.map(item => ({...item})),
                sharedHotspots: hostDiskSummary.sharedHotspots.map(hotspot => ({...hotspot}))
            }} : {})}, errors}
}

/** @summary Gives the outside repair owner bounded, evidence-specific classification and handback instructions. */
function outsideRepairAsk({head, ciRepair}) {
    if (!ciRepair) return '';
    const {evidenceKey, kind, incompleteReads} = ciRepair;
    return `Evidence key: ${evidenceKey ?? 'unknown'}\nObserved classification: ${kind}\n` +
        (incompleteReads ? `Incomplete reads: ${incompleteReads.join(', ')}.\n` +
            'Inspect beyond the reported read windows before another classification.\n' : '') +
        (evidenceKey
            ? 'As the maintainer, investigate this exact evidence; retain mechanical repair ownership, or publish an actionable content handback.\n' +
                'Maintainer-only classification record (replace mechanical|content with the investigated kind):\n' +
                `<!-- neo-ci-repair-classification:v1 ${JSON.stringify({head, evidenceKey, kind: 'mechanical|content'})} -->\n`
            : 'As the maintainer, investigate incomplete evidence before classifying; retain mechanical repair ownership until the cause is known, or publish an actionable content handback once evidenced.\n') +
        'No content changes without scoped consent; no automatic alternate acceptance or new author deadline. ' +
        'Mechanical classification is not task completion; operation or handback completion remains separate.\n\n';
}

/**
 * @summary What a `repair-ci` wake says failed: the first three names in its subject, all of them in its body.
 * @param {String[]|null} names Failing checks from the producer snapshot or native send-time read; null when unread.
 * @param {Boolean} [snapshot=false] Whether these names belong to the producer's evidence snapshot.
 * @returns {{subject: String, body: String}}
 * @private
 */
function failingOf(names, snapshot = false) {
    if (!names) return {subject: 'unknown', body: snapshot ? 'unknown; producer-snapshot check names are unavailable for this wake' : 'unknown; the names could not be read'};
    if (!names.length) return snapshot ? {subject: 'none in the producer snapshot', body: 'none in the producer snapshot'}
        : {subject: 'none at send time', body: 'none when this wake was sent'};

    return {subject: names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : ''), body: names.join(', ')}
}

/**
 * @summary Composes the wake a validated observation sends. It wakes its recipient at normal priority: a system
 * observation is neither operator steering nor drain-first. The task keeps the full identity a reader needs to
 * re-check the live pull request. An `unblocked` wake leads with the issue it unblocked, since that ticket is the
 * recipient's, and names the merge after it. An escalation names its holder and says what it asks of the rotation
 * seat; the holder is part of the task identity, so two escalated holders are two tasks.
 * @param {Object} observation A {@link validateOpenWorkObservation} result.
 * @returns {Object} An `addMessage` payload.
 */
export function composeOpenWorkWake(observation) {
    if (observation.kind === 'deployment-update') {
        const {kind, episode, to, reminder, updates} = observation;

        return {
            to,
            subject: '[deployment-update] Check the local Agent OS and Fleet Manager installation',
            body   : [
                'Fleet observed these running versions behind dev for at least a day.',
                ...updates.map(({component, revision, behindBy, ageHours}) =>
                    `- ${component} at ${revision.slice(0, 12)} · ${behindBy} commit${behindBy === 1 ? '' : 's'} behind · ${ageHours} h since first drift`),
                'Verify the live versions and coordinate maintenance under the existing update policy. This reminder grants no activation permission.'
            ].join('\n'),
            taggedConcepts: [kind],
            priority      : 'normal',
            wakeSuppressed: false,
            task          : {id: deploymentTaskId(observation), state: 'Submitted', producerRole: 'fleet-host', kind, episode, reminder}
        }
    }

    if (observation.kind === 'host-disk-pressure') {
        const
            {episode, to, hostDisk} = observation,
            {
                freeBytes, thresholdBytes, seatBytes, sharedBytes, apfsClonesPossible,
                topFolders, omittedFolders, extraWorktrees, omittedWorktrees
            }              = hostDisk,
            totalWorktrees = extraWorktrees.length + omittedWorktrees,
            wtSuffix       = totalWorktrees ? ` · ${totalWorktrees} extra worktree${totalWorktrees === 1 ? '' : 's'}` : '',
            lines          = [
                `Host volume free space is ${formatBytes(freeBytes)} (threshold: ${formatBytes(thresholdBytes)}).`,
                `Your private tree: ${formatBytes(seatBytes)}${sharedBytes !== null ? ` · shared tree: ${formatBytes(sharedBytes)}` : ''}.`,
                ...(apfsClonesPossible ? ['APFS note: folder sizes may include clone-shared extents; confirm actual reclaimed space with `df -h`.'] : []),
                `Episode: ${episode}`
            ];

        if (topFolders.length || omittedFolders > 0) {
            lines.push('', 'Largest folders (name · size · last modified):');
            for (const folder of topFolders) {
                lines.push(`- ${folder.name} · ${formatBytes(folder.bytes)} · ${folder.modifiedAt}`)
            }
            if (omittedFolders > 0) {
                lines.push(`- ${omittedFolders} top folder${omittedFolders === 1 ? '' : 's'} omitted (token-length bounds — never shortened; inspect your private tree directly).`)
            }
        }

        if (extraWorktrees.length || omittedWorktrees > 0) {
            lines.push('', 'Extra / prunable git worktrees:');
            for (const wt of extraWorktrees) {
                lines.push(`- ${wt.repo} · ${wt.path} · ${wt.branch ? `[${wt.branch}]` : '(detached HEAD)'}${wt.prunable ? ' [prunable]' : ''}`)
            }
            if (omittedWorktrees > 0) {
                lines.push(`- ${omittedWorktrees} additional worktree${omittedWorktrees === 1 ? '' : 's'} omitted (list limit or path/token bounds — never shortened; run \`git worktree list\` locally to inspect).`)
            }
        }

        lines.push('', 'Inspect and remove only your own outdated studies, scratch, and merged/prunable worktrees; never delete another seat\'s files or active pinned inputs. The Fleet host deletes nothing automatically.');

        return {
            to,
            subject       : `[host-disk-pressure] ${formatBytes(freeBytes)} free · your tree is ${formatBytes(seatBytes)}${wtSuffix}`,
            body          : lines.join('\n'),
            taggedConcepts: ['disk-pressure', 'host-disk'],
            priority      : 'normal',
            wakeSuppressed: false,
            task          : {
                id          : `host-disk-pressure:${JSON.stringify([to, episode])}`,
                state       : 'Submitted',
                producerRole: 'fleet-host-disk',
                kind        : 'host-disk-pressure',
                episode
            }
        }
    }

    if (observation.kind === 'host-disk-pressure-summary') {
        const
            {episode, hostDiskSummary} = observation,
            {
                state, freeBytes, thresholdBytes, apfsClonesPossible,
                wokenSeats, asleepSeats, sharedHotspots, omittedHotspots
            }         = hostDiskSummary,
            recovered = state === 'recovered',
            lines     = [
                recovered
                    ? `Host volume free space recovered to ${formatBytes(freeBytes)} (threshold: ${formatBytes(thresholdBytes)}).`
                    : `Host volume free space dropped to ${formatBytes(freeBytes)} (threshold: ${formatBytes(thresholdBytes)}).`,
                ...(apfsClonesPossible ? ['APFS note: folder sizes may include clone-shared extents; confirm reclaimed space with `df -h`.'] : []),
                `Episode: ${episode}`,
                `Woken seats: ${wokenSeats.length ? wokenSeats.join(', ') : 'none'}`
            ];

        if (!recovered && asleepSeats.length) {
            lines.push('', 'Asleep or dark seats above private-root floor:');
            for (const item of asleepSeats) {
                lines.push(`- ${item.seat} · private ${formatBytes(item.seatBytes)}${item.sharedBytes !== null ? ` · shared ${formatBytes(item.sharedBytes)}` : ''} · ${item.extraWorktreeCount} extra worktree${item.extraWorktreeCount === 1 ? '' : 's'}`)
            }
        }

        if (!recovered && (sharedHotspots.length || omittedHotspots > 0)) {
            lines.push('', 'Shared hotspots (unowned or below-floor seats):');
            for (const hotspot of sharedHotspots) {
                lines.push(`- ${hotspot.name} · ${formatBytes(hotspot.bytes)} · ${hotspot.modifiedAt}`)
            }
            if (omittedHotspots > 0) {
                lines.push(`- ${omittedHotspots} additional shared hotspot${omittedHotspots === 1 ? '' : 's'} omitted (list limit or name bounds — inspect shared root directly).`)
            }
        }

        return {
            to            : 'AGENT:*',
            subject       : recovered ? `defect-note: [recovered] ${HOST_DISK_NOTE_CORE}` : `defect-note: ${HOST_DISK_NOTE_CORE}`,
            body          : lines.join('\n'),
            taggedConcepts: ['defect-note', 'disk-pressure', 'host-disk'],
            priority      : 'normal',
            wakeSuppressed: true
        }
    }

    if (observation.kind === 'external-issue-reply') {
        const {repo, number, episode, to} = observation;

        return {
            to,
            subject       : `[external-issue-reply] ${repo}#${number}`,
            body          : `A new reply arrived on this enrolled GitHub issue.\nhttps://github.com/${repo}/issues/${number}#${episode}`,
            relatedTickets: [`${repo}#${number}`],
            priority      : 'normal',
            wakeSuppressed: false
        }
    }

    const
        {repo, number, head, kind, episode, to, failedChecks, ciRepair, unblocks, holder = null, requestReviewer = null} = observation,
        pr                                                                             = `${repo}#${number}`,
        reason                                                                         = ciRepair ? 'CI is red on an outside contributor head'
            : requestReviewer && kind === 'review' ? 'a review is due on the current head' : OPEN_WORK_WAKE_REASONS[kind],
        failing                                                                        = kind === 'repair-ci' ? failingOf(failedChecks, !!ciRepair) : null,
        issue                                                                          = kind === 'unblocked' ? unblocks.split('#') : null,
        closeout                                                                       = kind === 'closeout',
        ask                                                                            = ESCALATION_ASKS[kind] ? `${ESCALATION_ASKS[kind]} ` : '',
        lead                                                                           = issue
            ? `https://github.com/${issue[0]}/issues/${issue[1]}\nUnblocked by: https://github.com/${repo}/pull/${number} at ${head}\n`
            : closeout
                ? `https://github.com/${repo}/issues/${number}\n`
                : `https://github.com/${repo}/pull/${number}\nHead: ${head}\n`;

    return {
        to,
        subject: requestReviewer
            ? `[open-work:${kind}] ${pr}: request ${requestReviewer}'s review`
            : `[open-work:${kind}] ${issue ? unblocks : pr}: observed ${reason}${failing ? ` — failing: ${failing.subject}` : ''}`,
        body   : lead +
            `Observed action: ${kind} — ${reason}.\n${failing ? `Failing checks: ${failing.body}.\n` : ''}` +
            `${holder ? `Holder: ${holder}\n` : ''}` +
            `${requestReviewer ? `Requested reviewer: ${requestReviewer}\n` : ''}` +
            `Episode: ${episode}\n\n` + outsideRepairAsk(observation) + ask +
            (requestReviewer
                ? `Request ${requestReviewer}'s review on this pull request (for example via manage_pr_reviewers), then you are done. `
                : '') +
            (issue
                ? 'Re-check the live issue and its remaining blockers before acting. '
                : closeout
                    ? 'Re-check the live issue and its sub-issues before acting. '
                    : 'Re-check the live pull request, head, checks and review state before acting. ') +
            'This message describes a producer observation, not a guarantee of the current state.',
        relatedTickets: issue ? [unblocks, pr] : [pr],
        priority      : 'normal',
        wakeSuppressed: false,
        task          : {
            id          : `open-work:${JSON.stringify([repo, number, head, to, kind, episode, ...(holder ? [holder] : []), ...(requestReviewer ? [requestReviewer] : [])])}`,
            state       : 'Submitted',
            producerRole: 'fleet-open-work', kind, head, episode
        }
    }
}
