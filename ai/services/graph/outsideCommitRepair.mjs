/**
 * @module ai/services/graph/outsideCommitRepair
 * @summary Pure outside-PR commit-repair classification and approval-eligibility contract shared by
 * `admittedFamilyResolution`, `agentFamilyResolution`, `PullRequestService`, and Fleet `openWork*`.
 *
 * Enforces outside-PR repair eligibility: a seat that pushes a content repair cannot approve that PR and its family joins
 * the PR's author-family union; base-only merges without semantic choices and verified mechanical
 * hygiene add no family; missing, truncated, or unbound evidence fails closed.
 */

const
    COMMIT_OID_RE        = /^[a-f0-9]{40}$/i,
    POSITIVE_DECIMAL_RE  = /^[1-9][0-9]*$/,
    ASSISTANCE_MARKER    = 'neo-assistance:',
    MEMBER_ASSOCIATIONS  = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']),
    GITHUB_WEB_FLOW_ID   = '19864447',
    GITHUB_WEB_FLOW_NAME = 'web-flow',
    BASE_RECEIPT_KEYS    = ['kind', 'head', 'previousHead', 'operation'],
    CONTENT_RECEIPT_KEYS = [...BASE_RECEIPT_KEYS, 'offerCommentId', 'consentCommentId'],
    HUNK_HEADER_RE       = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/,
    NO_NEWLINE_MARKER    = '\\ No newline at end of file',
    DIFF_PREAMBLE_RE     = /^(?:diff --git |index |--- |\+\+\+ |old mode |new mode |rename from |rename to |similarity index )/;

export const hasExactKeys = (value, keys) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export const lowerOid = value => typeof value === 'string' && COMMIT_OID_RE.test(value) ? value.toLowerCase() : null;

/**
 * @summary Normalizes a GitHub Actor / CommitUser.user record to `{login, __typename, databaseId}`.
 * Only `__typename === 'User'` retains a positive decimal `databaseId`.
 * @param {Object|null|undefined} actor
 * @returns {Readonly<{login: String|null, __typename: String|null, databaseId: String|null}>}
 */
export function normalizeCommitActor(actor) {
    const
        type = typeof actor?.__typename === 'string' ? actor.__typename : null,
        raw  = actor?.databaseId,
        id   = typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? String(raw)
            : typeof raw === 'string' && POSITIVE_DECIMAL_RE.test(raw) ? raw : null,
        login = typeof actor?.login === 'string' && actor.login.trim() ? actor.login.trim() : null;

    return Object.freeze({__typename: type, databaseId: type === 'User' ? id : null, login});
}

/**
 * @summary Compares two normalized actors under `admitted` (immutable `databaseId`) or `legacy` (login) mode.
 * @param {Object|null|undefined} a
 * @param {Object|null|undefined} b
 * @param {'admitted'|'legacy'} [mode='admitted']
 * @returns {Boolean}
 */
export function sameCommitActor(a, b, mode = 'admitted') {
    return mode === 'admitted'
        ? Boolean(a?.databaseId && b?.databaseId && a.databaseId === b.databaseId)
        : Boolean(a?.login && b?.login && a.login.toLowerCase() === b.login.toLowerCase());
}

/**
 * @summary Recognizes GitHub's verified `web-flow` platform committer so UI-signed opener commits
 * are not misread as maintainer pushes. Never supplies missing author identity.
 * @param {Object|null|undefined} actor
 * @returns {Boolean}
 */
export function isGitHubWebFlow(actor) {
    if (!actor || typeof actor !== 'object') return false;
    const norm = normalizeCommitActor(actor);
    if (norm.databaseId !== null) {
        return norm.databaseId === GITHUB_WEB_FLOW_ID && norm.login === GITHUB_WEB_FLOW_NAME;
    }
    return norm.login === GITHUB_WEB_FLOW_NAME && (norm.__typename === null || norm.__typename === 'User');
}

/**
 * @summary Parses one standalone `<!-- neo-assistance:v1 {...} -->` push receipt outside fenced code
 * blocks and blockquotes, requiring a verified member author. Copied, malformed, or duplicate markers return `null`.
 * @param {Object|null|undefined} comment `{body, authorAssociation, author}`
 * @returns {Readonly<Object>|null}
 */
export function parseAssistancePushRecord(comment) {
    const body = comment?.body;
    if (typeof body !== 'string' || body.split(ASSISTANCE_MARKER).length !== 2) return null;
    if (!MEMBER_ASSOCIATIONS.has(comment?.authorAssociation)) return null;

    const author = normalizeCommitActor(comment?.author);
    if (!author.login) return null;

    let fence = null, htmlComment = false;
    for (const line of body.split(/\r?\n/)) {
        if (fence) {
            const close = /^ {0,3}([`~]+)\s*$/.exec(line)?.[1];
            if (close && close.length >= fence.length && [...close].every(ch => ch === fence[0])) fence = null;
            continue;
        }
        const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if (opening) { fence = opening; continue; }
        if (htmlComment) { if (line.includes('-->')) htmlComment = false; continue; }
        if (/^\s*>/.test(line)) continue;

        const match = /^<!-- neo-assistance:v1 (\{.*\}) -->$/.exec(line);
        if (match) {
            try {
                const
                    parsed        = JSON.parse(match[1]),
                    hasContentIds = hasExactKeys(parsed, CONTENT_RECEIPT_KEYS),
                    head          = lowerOid(parsed?.head),
                    previousHead  = lowerOid(parsed?.previousHead),
                    operation     = typeof parsed?.operation === 'string' ? parsed.operation.trim() : '';

                if (parsed?.kind !== 'push' || (!hasContentIds && !hasExactKeys(parsed, BASE_RECEIPT_KEYS))) return null;
                if (!head || !previousHead || !operation) return null;
                if (hasContentIds && (!Number.isSafeInteger(parsed.offerCommentId) || parsed.offerCommentId < 1 ||
                    !Number.isSafeInteger(parsed.consentCommentId) || parsed.consentCommentId < 1)) return null;

                return Object.freeze({
                    author,
                    consentCommentId: hasContentIds ? parsed.consentCommentId : null,
                    head,
                    kind            : 'push',
                    offerCommentId  : hasContentIds ? parsed.offerCommentId : null,
                    operation,
                    previousHead
                });
            } catch {
                return null;
            }
        }
        if (line.includes('<!--') && !line.includes('-->')) htmlComment = true;
    }

    return null;
}

/**
 * @summary Extracts all verified member `neo-assistance:v1` push receipts from PR comments.
 * @param {Array<Object>} [comments=[]]
 * @returns {ReadonlyArray<Object>}
 */
export function collectAssistancePushRecords(comments = []) {
    return Object.freeze(Array.isArray(comments) ? comments.map(parseAssistancePushRecord).filter(Boolean) : []);
}

/**
 * @summary Verifies via strict hunk-counted unified-diff parsing that a patch performs ONLY
 * `CRLF`↔`LF` or EOF newline normalization, rejecting header-like hunk content and standalone EOF markers.
 * @param {String} patch
 * @returns {Boolean}
 */
export function isMechanicalOnlyPatch(patch) {
    if (typeof patch !== 'string' || !patch.length || /^Binary files /m.test(patch)) return false;

    const lines   = patch.split('\n');
    let   sawHunk = false, sawChange = false, inHunk = false, oldRem = 0, newRem = 0, i = 0;

    while (i < lines.length) {
        const line = lines[i];

        if (!inHunk) {
            const match = HUNK_HEADER_RE.exec(line);
            if (match) {
                oldRem  = match[1] === undefined ? 1 : Number(match[1]);
                newRem  = match[2] === undefined ? 1 : Number(match[2]);
                sawHunk = true;
                inHunk  = oldRem > 0 || newRem > 0;
                i++;
                continue;
            }
            if (line === '' || DIFF_PREAMBLE_RE.test(line)) {
                i++;
                continue;
            }
            return false;
        }

        if (line.startsWith(' ')) {
            oldRem--;
            newRem--;
            i++;
            if (oldRem < 0 || newRem < 0) return false;
            if (lines[i] === NO_NEWLINE_MARKER) i++;
            if (oldRem === 0 && newRem === 0) inHunk = false;
            continue;
        }

        if (line.startsWith('-') || line.startsWith('+')) {
            const removed     = [], added = [];
            let   blockSawEof = false;

            while (i < lines.length) {
                const cur = lines[i];
                if (cur === NO_NEWLINE_MARKER) {
                    blockSawEof = true;
                    i++;
                    continue;
                }
                if (cur.startsWith('-')) {
                    if (oldRem === 0) return false;
                    oldRem--;
                    const raw = cur.slice(1);
                    removed.push({raw, norm: raw.replace(/\r$/, '')});
                    i++;
                    continue;
                }
                if (cur.startsWith('+')) {
                    if (newRem === 0) return false;
                    newRem--;
                    const raw = cur.slice(1);
                    added.push({raw, norm: raw.replace(/\r$/, '')});
                    i++;
                    continue;
                }
                break;
            }

            if (removed.length === 0 || removed.length !== added.length ||
                removed.some((r, idx) => r.norm !== added[idx].norm) ||
                (!blockSawEof && !removed.some((r, idx) => r.raw !== added[idx].raw))) {
                return false;
            }
            sawChange = true;
            if (oldRem === 0 && newRem === 0) inHunk = false;
            continue;
        }

        return false;
    }

    if (inHunk && (oldRem !== 0 || newRem !== 0)) return false;
    return sawHunk && sawChange;
}

/**
 * @summary Classifies one non-opener commit strictly from git parent topology, actual diff evidence,
 * and verified public operation receipts — never from commit titles or comment markers alone.
 * @param {Object} commit Normalized commit carrying `{oid, parents, diffEvidence}`.
 * @param {Object} [options]
 * @param {Array<Object>} [options.assistanceReceipts=[]] Verified `neo-assistance:v1` push receipts.
 * @param {Boolean} [options.assistanceReceiptsTruncated=false] Whether PR comment pagination missed older receipts.
 * @param {Array<Object>|null} [options.nonOpenerActors=null] Non-opener pushing actors on `commit`.
 * @param {Function|null} [options.actorsEqual=null] Actor equality predicate matching the caller's identity mode.
 * @returns {Readonly<{classification: 'base-only-merge'|'mechanical'|'content'|'unavailable', code: String|null}>}
 */
export function classifyRepairCommit(commit, {
    assistanceReceipts = [],
    assistanceReceiptsTruncated = false,
    nonOpenerActors = null,
    actorsEqual = null
} = {}) {
    const
        out = (classification, code = null) => Object.freeze({classification, code}),
        oid = lowerOid(commit?.oid);

    if (!oid) return out('unavailable', 'repair-commit-oid-invalid');

    const matchingReceipts = Array.isArray(assistanceReceipts)
        ? assistanceReceipts.filter(r => r?.kind === 'push' && r?.head?.toLowerCase() === oid)
        : [];

    if (matchingReceipts.some(r => r.operation === 'content-repair')) return out('content');

    const diffEvidence = commit?.diffEvidence;
    if (!diffEvidence || typeof diffEvidence !== 'object' || diffEvidence.complete !== true) {
        return out('unavailable', typeof diffEvidence?.code === 'string' && diffEvidence.code ? diffEvidence.code : 'repair-diff-unavailable');
    }

    const
        parentCount = commit?.parents?.totalCount,
        parentOids  = Array.isArray(commit?.parents?.oids) ? commit.parents.oids : [];

    // 1. Contribution-preserving base-only merge: exact 2-parent merge on verified base with no conflict choices.
    if (parentCount === 2 && parentOids.length === 2) {
        const merge = diffEvidence.merge;
        if (!merge || typeof merge !== 'object') return out('unavailable', 'repair-merge-diff-unavailable');
        if (merge.filesComplete !== true && merge.cleanThreeWayTreeMatch !== true) {
            return out('unavailable', merge.code ?? 'repair-merge-diff-truncated');
        }
        const cleanBaseMerge = merge.baseParentVerified === true && (
            merge.cleanThreeWayTreeMatch === true ||
            (merge.everyChangedFileMatchesBaseParent === true && merge.disjointFromBranchChanges === true && merge.matchesBaseDeltaExactly === true)
        );
        return out(cleanBaseMerge ? 'base-only-merge' : 'content');
    }

    // 2. Verified mechanical hygiene: requires BOTH mechanical-only diff AND operation/parent/actor-bound receipt.
    const
        sameFn        = typeof actorsEqual === 'function' ? actorsEqual
            : (a, b) => sameCommitActor(a, b, 'admitted') || sameCommitActor(a, b, 'legacy'),
        fallbackActor = commit?.committer && !isGitHubWebFlow(commit.committer) ? commit.committer : commit?.author,
        pushingActors = Array.isArray(nonOpenerActors) && nonOpenerActors.length > 0 ? nonOpenerActors
            : [fallbackActor].map(normalizeCommitActor).filter(a => a.databaseId || a.login),
        parentHead    = parentCount === 1 && parentOids.length === 1 ? lowerOid(parentOids[0]) : null,
        boundReceipt  = Boolean(parentHead && pushingActors.length > 0) && matchingReceipts.some(r => {
            const receiptAuthor = normalizeCommitActor(r.author);
            return r.operation === 'mechanical' && r.previousHead?.toLowerCase() === parentHead &&
                pushingActors.every(actor => sameFn(receiptAuthor, actor));
        });

    if (boundReceipt || (assistanceReceiptsTruncated === true && Boolean(parentHead && pushingActors.length > 0))) {
        if (diffEvidence.filesComplete !== true || !Array.isArray(diffEvidence.files)) {
            return out('unavailable', 'repair-diff-truncated');
        }
        const allMechanical = diffEvidence.files.length === 0 || diffEvidence.files.every(file =>
            file?.status === 'modified' && file.patchTruncated !== true && isMechanicalOnlyPatch(file.patch)
        );
        if (allMechanical) {
            return boundReceipt
                ? out('mechanical')
                : out('unavailable', 'repair-receipt-comments-truncated');
        }
    }

    return out('content');
}

/**
 * @summary Extracts verified non-opener pushing actors for a commit, reporting missing/unlinked commit
 * identity via `{valid: false, code}` without losing non-opener author detection when committer is missing.
 * @param {Object} commit
 * @param {Object} opener
 * @param {Object} [options]
 * @param {'admitted'|'legacy'} [options.mode='admitted']
 * @param {Function|null} [options.actorsEqual=null]
 * @returns {{actors: Array<Object>, code: String|null, valid: Boolean}}
 */
export function nonOpenerCommitActors(commit, opener, {mode = 'admitted', actorsEqual = null} = {}) {
    const
        hasId      = actor => mode === 'admitted' ? Boolean(actor?.databaseId) : Boolean(actor?.login),
        sameFn     = typeof actorsEqual === 'function' ? actorsEqual : (a, b) => sameCommitActor(a, b, mode),
        normOpener = normalizeCommitActor(opener),
        author     = normalizeCommitActor(commit?.author),
        committer  = commit?.committer ? normalizeCommitActor(commit.committer) : null;

    if (!hasId(author)) return {actors: [], code: 'repair-commit-identity-unavailable', valid: false};

    const nonOpenerAuthor = !sameFn(author, normOpener);
    if (!committer) {
        return {actors: nonOpenerAuthor ? [author] : [], code: 'repair-commit-identity-unavailable', valid: false};
    }

    const candidates = [author];
    if (!isGitHubWebFlow(committer)) {
        if (!hasId(committer)) {
            return {actors: nonOpenerAuthor ? [author] : [], code: 'repair-commit-identity-unavailable', valid: false};
        }
        if (!sameFn(committer, author)) candidates.push(committer);
    }

    return {
        actors: candidates.filter(actor => !sameFn(actor, normOpener)),
        code  : null,
        valid : true
    };
}

/**
 * @summary Evaluates the complete commit set of an outside PR to identify verified content-repair
 * authors and their canonical families. Fails closed on missing/truncated commit history, head
 * mismatch, missing commit identities, unreadable diffs, or unclassified repair-author families.
 * @param {Object} options
 * @returns {Readonly<Object>}
 */
export function evaluateOutsideRepairCommits({
    opener,
    headRefOid = null,
    commits,
    commitsComplete,
    commitsTotalCount = null,
    assistanceReceipts = [],
    assistanceReceiptsTruncated = false,
    mode = 'admitted',
    resolveActorIdentity,
    sameActor = null
} = {}) {
    const empty = (state, code = null) => Object.freeze({
        code,
        commitCount            : Array.isArray(commits) ? commits.length : 0,
        contentRepairCommitOids: Object.freeze([]),
        repairAuthorFamilies   : Object.freeze([]),
        repairAuthorIds        : Object.freeze([]),
        repairAuthorLogins     : Object.freeze([]),
        repairSeats            : Object.freeze([]),
        state
    });

    if (!Array.isArray(commits) || commitsComplete !== true || commits.length === 0) {
        return empty('unavailable', 'repair-commit-history-unavailable');
    }
    if (commitsTotalCount !== null && commitsTotalCount !== undefined &&
        (!Number.isSafeInteger(commitsTotalCount) || commitsTotalCount !== commits.length)) {
        return empty('unavailable', 'repair-commit-history-truncated');
    }

    const
        hasId      = actor => mode === 'admitted' ? Boolean(actor?.databaseId) : Boolean(actor?.login),
        normOpener = normalizeCommitActor(opener);

    if (!hasId(normOpener)) return empty('unavailable', 'repair-opener-identity-unavailable');
    if (typeof headRefOid === 'string' && headRefOid.length > 0 &&
        commits.at(-1)?.oid?.toLowerCase() !== headRefOid.toLowerCase()) {
        return empty('unavailable', 'repair-commit-head-mismatch');
    }

    const
        actorsEqual = typeof sameActor === 'function' ? sameActor : (a, b) => sameCommitActor(a, b, mode),
        repairIds   = new Set(), repairLogins = new Set(), repairSeats = new Set(), repairFamilies = new Set(),
        contentOids = [];

    for (const commit of commits) {
        const oid = lowerOid(commit?.oid);
        if (!oid) return empty('unavailable', 'repair-commit-oid-invalid');

        const {actors: nonOpener, code, valid} = nonOpenerCommitActors(commit, normOpener, {actorsEqual, mode});
        if (!valid) return empty('unavailable', code);
        if (nonOpener.length === 0) continue;

        const classified = classifyRepairCommit(commit, {
            actorsEqual,
            assistanceReceipts,
            assistanceReceiptsTruncated: Boolean(assistanceReceiptsTruncated),
            nonOpenerActors            : nonOpener
        });
        if (classified.classification === 'unavailable') return empty('unavailable', classified.code);
        if (classified.classification !== 'content') continue;

        contentOids.push(oid);
        for (const actor of nonOpener) {
            const resolved = typeof resolveActorIdentity === 'function' ? resolveActorIdentity(actor, commit) : null;
            if (!resolved || resolved.classified !== true || typeof resolved.family !== 'string' || !resolved.family) {
                return empty('unavailable', resolved?.code ?? 'repair-author-family-unclassified');
            }
            if (resolved.id) repairIds.add(String(resolved.id));
            if (resolved.login) repairLogins.add(String(resolved.login));
            if (resolved.seat) repairSeats.add(String(resolved.seat));
            repairFamilies.add(resolved.family);
        }
    }

    return Object.freeze({
        code                   : null,
        commitCount            : commits.length,
        contentRepairCommitOids: Object.freeze(contentOids),
        repairAuthorFamilies   : Object.freeze([...repairFamilies].sort()),
        repairAuthorIds        : Object.freeze([...repairIds].sort()),
        repairAuthorLogins     : Object.freeze([...repairLogins].sort()),
        repairSeats            : Object.freeze([...repairSeats].sort()),
        state                  : 'complete'
    });
}

/**
 * @summary Partitions `APPROVED` reviews into excluded (content-repairing seat), stale (off-head on
 * an outside PR requiring current-head coverage), and eligible approvals. Shared by both admitted
 * and legacy verdict resolvers.
 * @param {Array<Object>} approvals
 * @param {Object} options
 * @returns {{eligible: Object[], excludedApprovers: String[], staleApprovers: String[], requireCurrentHead: Boolean}}
 */
export function partitionOutsideApprovals(approvals, {
    outside = false,
    headRefOid = null,
    repairAuthorIds = [],
    getId,
    getLogin,
    getCommitOid = review => {
        const oid = review?.commit?.oid ?? review?.oid ?? null;
        return typeof oid === 'string' && oid.trim() ? oid.trim().toLowerCase() : null;
    }
} = {}) {
    const
        headOid            = typeof headRefOid === 'string' && headRefOid.trim() ? headRefOid.trim().toLowerCase() : null,
        requireCurrentHead = outside && Boolean(headOid) &&
            (repairAuthorIds.length > 0 || approvals.some(review => Boolean(getCommitOid(review)))),
        excludedSet        = new Set(repairAuthorIds),
        excluded           = [], stale = [], eligible = [];

    for (const review of approvals) {
        const id = getId(review);
        if (id && excludedSet.has(id)) {
            excluded.push(getLogin(review));
        } else if (requireCurrentHead && getCommitOid(review) !== headOid) {
            stale.push(getLogin(review));
        } else {
            eligible.push(review);
        }
    }

    return {
        eligible,
        excludedApprovers: [...new Set(excluded.filter(Boolean))].sort(),
        requireCurrentHead,
        staleApprovers   : [...new Set(stale.filter(Boolean))].sort()
    };
}

/**
 * @summary Unpacks an {@link evaluateOutsideRepairCommits} result against disclosed families into
 * normalized verdict fields, preserving fail-closed repair unavailability.
 * @param {Object|null|undefined} repair
 * @param {Array<String>} [disclosedFamilies=[]]
 * @returns {{authorFamilies: String[], repairAuthorFamilies: String[], repairAuthorIds: String[],
 *     repairAuthorLogins: String[], repairEvidenceCode: String|null, repairEvidenceUnavailable: Boolean}}
 */
export function applyOutsideRepairVerdict(repair, disclosedFamilies = []) {
    const disclosed = Array.isArray(disclosedFamilies) ? disclosedFamilies : [];
    if (repair?.state !== 'complete') {
        return {
            authorFamilies           : [...new Set(disclosed)].sort(),
            repairAuthorFamilies     : [],
            repairAuthorIds          : [],
            repairAuthorLogins       : [],
            repairEvidenceCode       : repair?.code ?? 'repair-commit-history-unavailable',
            repairEvidenceUnavailable: true
        };
    }
    return {
        authorFamilies           : [...new Set([...disclosed, ...repair.repairAuthorFamilies])].sort(),
        repairAuthorFamilies     : [...repair.repairAuthorFamilies],
        repairAuthorIds          : [...repair.repairAuthorIds],
        repairAuthorLogins       : [...repair.repairAuthorLogins],
        repairEvidenceCode       : null,
        repairEvidenceUnavailable: false
    };
}

/**
 * @summary Computes the raw `crossFamily` boolean/null verdict from eligible approvals, author
 * family union, and repairing-author ids. Shared by admitted and legacy verdict resolvers.
 * @param {Object} options
 * @returns {Boolean|null}
 */
export function resolveOutsideCrossFamilyBoolean({
    eligibleCount = 0,
    approvalsCount = 0,
    requireCurrentHead = false,
    authorFamilies = [],
    approvingFamilies = [],
    repairAuthorIds = []
} = {}) {
    if (eligibleCount === 0) {
        return approvalsCount > 0 && requireCurrentHead || repairAuthorIds.length > 0 || authorFamilies.length > 0
            ? false
            : null;
    }
    if (authorFamilies.length > 0) {
        return approvingFamilies.some(family => !authorFamilies.includes(family));
    }
    return repairAuthorIds.length > 0 ? approvingFamilies.length > 0 : null;
}

/**
 * @summary Whether a family label is a concrete attested model family (non-empty and not the `'unknown'` sentinel).
 * @param {*} value
 * @returns {Boolean}
 */
export function isKnownModelFamily(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.toLowerCase() !== 'unknown';
}

/**
 * @summary Whether a `seatFamilies` map carries at least one concrete attested model family.
 * @param {Object<String,String>|null|undefined} seatFamilies
 * @returns {Boolean}
 */
export function hasKnownSeatFamilies(seatFamilies) {
    return Boolean(seatFamilies && typeof seatFamilies === 'object' &&
        Object.values(seatFamilies).some(isKnownModelFamily));
}

/**
 * @summary Derives the normalized author-family union, repairing seats, and repairing actor ids for
 * an outside PR row from disclosed families and head-bound repair evidence. Shared by
 * `resolveOutsideApprovalEligibility` and Fleet's `openWorkWakes`.
 * @param {Object} options
 * @returns {Object}
 */
export function resolveOutsideAuthorContext({
    disclosedFamilies = [],
    head = null,
    outsideRepair = null,
    seatFamilies = null
} = {}) {
    const
        validDisclosed = Array.isArray(disclosedFamilies) && disclosedFamilies.every(f => typeof f === 'string' && f.length > 0),
        clean          = list => [...new Set(list.filter(item => typeof item === 'string' && item.length > 0))].sort(),
        families       = new Set(Array.isArray(disclosedFamilies) ? disclosedFamilies.filter(f => typeof f === 'string' && f.length > 0) : []),
        repairValid    = Boolean(
            outsideRepair && typeof outsideRepair === 'object' && !Array.isArray(outsideRepair) &&
            outsideRepair.state === 'complete' && typeof head === 'string' && head.length > 0 &&
            outsideRepair.head === head && Array.isArray(outsideRepair.repairAuthorFamilies) &&
            Array.isArray(outsideRepair.repairSeats) && Array.isArray(outsideRepair.repairAuthorIds)
        );

    let repairSeats = [], repairAuthorIds = [], missingRepairFamily = false;
    if (repairValid) {
        const
            rawRepairFamilies   = clean(outsideRepair.repairAuthorFamilies),
            knownRepairFamilies = rawRepairFamilies.filter(isKnownModelFamily);
        repairSeats     = clean(outsideRepair.repairSeats);
        repairAuthorIds = clean(outsideRepair.repairAuthorIds);
        knownRepairFamilies.forEach(family => families.add(family));
        if (rawRepairFamilies.length > knownRepairFamilies.length) missingRepairFamily = true;
        if (repairSeats.length > 0 && knownRepairFamilies.length === 0) {
            for (const seat of repairSeats) {
                const family = seatFamilies?.[seat];
                if (isKnownModelFamily(family)) families.add(family);
                else missingRepairFamily = true;
            }
        }
    }

    return {
        authorFamilies: [...families].sort(),
        missingRepairFamily,
        repairAuthorIds,
        repairSeats,
        repairValid,
        validDisclosed
    };
}

/**
 * @summary Shared browser-safe outside-PR approval eligibility predicate used by Fleet's
 * `openWorkHolder` and `openWorkWakes`, applying the same author-family union, repairing-seat
 * exclusion, and fail-closed evidence rule as `admittedFamilyResolution#resolveVerdict`.
 * @param {Object} options
 * @returns {Readonly<Object>}
 */
export function resolveOutsideApprovalEligibility({
    eligible = false,
    head = null,
    disclosedFamilies = [],
    outsideRepair = null,
    seatFamilies = null,
    unclassifiedSeats = null,
    opinions = []
} = {}) {
    const
        safeOpinions = Array.isArray(opinions) ? opinions : [],
        makeResult   = ({approved, authorFamilies = [], counts, evidenceCode = null, evidenceComplete = true, named = false, repairAuthorIds = [], repairEvidenceMissing = false, repairSeats = [], unverifiableApproval = false}) =>
            Object.freeze({
                approved,
                authorFamilies : Object.freeze(authorFamilies),
                counts,
                evidenceCode,
                evidenceComplete,
                named,
                repairAuthorIds: Object.freeze(repairAuthorIds),
                repairEvidenceMissing,
                repairSeats    : Object.freeze(repairSeats),
                unverifiableApproval
            });

    if (!eligible) {
        return makeResult({
            approved: safeOpinions.some(o => o?.onHead && o.state === 'APPROVED'),
            counts  : () => true
        });
    }

    const {
        authorFamilies,
        missingRepairFamily,
        repairAuthorIds,
        repairSeats,
        repairValid,
        validDisclosed
    } = resolveOutsideAuthorContext({disclosedFamilies, head, outsideRepair, seatFamilies});

    if (!validDisclosed || !repairValid) {
        const evidenceCode = !validDisclosed ? 'author-disclosure-unavailable'
            : outsideRepair && typeof outsideRepair.code === 'string' && outsideRepair.code ? outsideRepair.code
                : outsideRepair?.head && head && outsideRepair.head !== head ? 'repair-commit-head-mismatch'
                    : 'repair-commit-history-unavailable';
        return makeResult({approved: false, counts: () => false, evidenceCode, evidenceComplete: false, repairEvidenceMissing: true});
    }

    const
        unclassifiedSet    = unclassifiedSeats instanceof Set
            ? unclassifiedSeats
            : new Set(Array.isArray(unclassifiedSeats) ? unclassifiedSeats : []),
        isExplicitUnknown  = reviewer => {
            if (!reviewer) return false;
            if (unclassifiedSet.has(reviewer)) return true;
            const raw = seatFamilies?.[reviewer];
            return typeof raw === 'string' && raw.trim().toLowerCase() === 'unknown';
        },
        evidenceComplete   = !missingRepairFamily,
        isRepairingOpinion = opinion => {
            const
                reviewer   = typeof opinion === 'string' ? opinion : opinion?.reviewer,
                reviewerId = typeof opinion === 'object' && opinion ? opinion.reviewerId : null;
            return Boolean((reviewer && repairSeats.includes(reviewer)) || (reviewerId && repairAuthorIds.includes(String(reviewerId))));
        },
        counts             = opinion => {
            if (!evidenceComplete) return false;
            if (opinion?.bot) return false;
            if (isRepairingOpinion(opinion)) return false;
            if (authorFamilies.length === 0) return true;
            const
                reviewer       = typeof opinion === 'string' ? opinion : opinion?.reviewer,
                approverFamily = reviewer && isKnownModelFamily(seatFamilies?.[reviewer]) ? seatFamilies[reviewer] : null;
            return Boolean(approverFamily && !authorFamilies.includes(approverFamily));
        },
        approved             = safeOpinions.some(o => o?.onHead && o.state === 'APPROVED' && counts(o)),
        // Incomplete evidence (missing/unbound approver or missing repair family) is distinct from a bound seat
        // explicitly classified as 'unknown' (a truly unclassified reviewer on a healthy family source).
        unverifiableApproval = Boolean(
            !approved && (authorFamilies.length > 0 || missingRepairFamily) &&
            safeOpinions.some(o => o?.onHead && o.state === 'APPROVED' && !o?.bot && !isRepairingOpinion(o) &&
                (missingRepairFamily || (!isKnownModelFamily(o?.reviewer ? seatFamilies?.[o.reviewer] : null) && !isExplicitUnknown(o?.reviewer))))
        );

    return makeResult({
        approved,
        authorFamilies,
        counts,
        evidenceCode: evidenceComplete ? null : 'repair-author-family-unclassified',
        evidenceComplete,
        named       : authorFamilies.length > 0 || repairSeats.length > 0 || repairAuthorIds.length > 0,
        repairAuthorIds,
        repairSeats,
        unverifiableApproval
    });
}
