/**
 * @module ai/services/github-workflow/shared/approverMerge
 * @summary Decides whether the seat whose approval counts may merge this very commit, or names what stands in the way.
 *
 * Strict readiness (`validateMergeReady`) speaks to somebody who looks once more before a merge, so an approval of an older
 * commit only advises there. This verdict is for a step that acts on an approval without another look. Nothing is left to
 * judgement: the approval names the commit, every changed path was read, and what could not be read refuses.
 */

import {isDeepStrictEqual} from 'node:util';
import {findMergeHold}     from './mergeHoldTokens.mjs';

/**
 * Paths that change how the team works or who may merge. They wait for the operator, whoever approved them. The last three
 * are what this verdict is made of: its modules, the service that reads for it, the query, the reader of stops, strict
 * readiness, and whose approval counts for which family. So nobody widens the rule by the rule itself.
 */
const GOVERNED_PATHS = [
    /(^|\/)(AGENTS|AGENTS_ATLAS|CLAUDE|GEMINI)\.md$/,
    /^\.agents\//,
    /^\.claude\/settings[^/]*\.json$/,
    /^\.codex\/rules\//,
    /^ai\/services\/github-workflow\/(PullRequestService|outsideRepairEvidence|queries\/pullRequestQueries|shared\/(approver[^/]*|mergeHoldTokens|mergeReadinessChecks))\.mjs$/,
    /^ai\/services\/graph\/(tenantFamilyRoster|disclosedModelFamilies|outsideCommitRepair)\.mjs$/,
    /^ai\/scripts\/lifecycle\/validateMergeReady\.mjs$/
];

/** Repositories that hold nothing but such rules. */
const GOVERNED_REPOSITORIES = ['neomjs/neo-agent-skills'];

/** GitHub answers at most 3,000 changed files, 100 on a page. */
const FILES_PER_PAGE = 100, MAX_FILE_PAGES = 30;

/** Names the first three. */
const shorten = names => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

/**
 * @summary Keeps what the verdict needs of a pull request's GraphQL node and no text of it, so that two reads compare equal.
 * @param {Object} pullRequest The node of `GET_MERGE_READINESS`.
 * @returns {{defaultBranch: String|null, changedFiles: Number|null, forcePushedAt: String|null|undefined, stops: Object[], talkComplete: Boolean,
 *     withoutChecks: Boolean}}
 *     `forcePushedAt` is `null` when the branch was never rewritten and `undefined` when that was not read. `stops` are those
 *     in the description, in comments and in reviews, `{login, place, token}`, `login` is `null` for a deleted account.
 *     `talkComplete` says that the description and every comment and review were read as GitHub shows them.
 */
export function readApproverFacts(pullRequest) {
    const {comments, reviews} = pullRequest,
          commit              = pullRequest.commits?.nodes?.[0]?.commit,
          forcePushes         = pullRequest.timelineItems?.nodes,
          texts               = [[pullRequest, 'the description'], ...(comments?.nodes ?? []).map(node => [node, 'a comment']), ...(reviews?.nodes ?? []).map(node => [node, 'a review'])];

    return {
        defaultBranch: pullRequest.baseRepository?.defaultBranchRef?.name ?? null,
        changedFiles : pullRequest.changedFiles ?? null,
        forcePushedAt: Array.isArray(forcePushes) ? forcePushes.at(-1)?.createdAt ?? null : undefined,
        stops        : texts
            .map(([node, place], index) => ({login: node?.author?.login ?? null, place, token: findMergeHold(node?.bodyHTML, {quotes: !index})}))
            .filter(({token}) => token),
        talkComplete : [comments, reviews].every(talk => talk?.pageInfo?.hasPreviousPage === false && talk.nodes) && texts.every(([node]) => typeof node?.bodyHTML === 'string'),
        withoutChecks: Boolean(commit?.oid) && commit.oid === pullRequest.headRefOid && commit.statusCheckRollup === null && commit.checkSuites?.totalCount === 0
    }
}

/**
 * @summary Reads every path a pull request changes, a renamed file under both names. A row that comes twice hides one that
 * is missing, so the names are counted and not the rows.
 * @param {Function} rest `(method, path)` of the captured operation.
 * @param {String} path The pull request's REST path.
 * @param {Number|null} expected How many files GitHub counts.
 * @returns {Promise<String[]|null>} `null` when the list is not complete.
 */
async function readChangedPaths(rest, path, expected) {
    const files = [];

    try {
        for (let page = 1; page <= MAX_FILE_PAGES; page++) {
            const rows = await rest('GET', `${path}/files?per_page=${FILES_PER_PAGE}&page=${page}`);

            files.push(...rows);

            if (rows.length < FILES_PER_PAGE) break
        }
    } catch {
        return null
    }

    const complete = [files.length, new Set(files.map(file => file?.filename)).size].every(count => count === expected) &&
        files.every(file => typeof file?.filename === 'string' && (file.status !== 'renamed' || typeof file.previous_filename === 'string'));

    return complete
        ? files.flatMap(file => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename])
        : null
}

/**
 * @summary Finds the approval that counts, or says why none does.
 * @param {Object} snapshot The normalized readiness snapshot.
 * @param {Object[]} onHead Approvals of another family that name the head, oldest first.
 * @returns {{review: Object|undefined, reason: Object|undefined}}
 */
function findApproval({approverFacts: {forcePushedAt}, approvals, headRefOid: head}, onHead) {
    if (forcePushedAt === undefined) {
        return {reason: {code: 'FORCE_PUSHES_UNREAD', message: 'It was not read whether the branch was rewritten after the approval.'}}
    }

    // After a rewrite GitHub may name the new commit for an older approval. Its reviewer never saw that commit.
    const review = onHead.findLast(({submittedAt}) => !forcePushedAt || submittedAt > forcePushedAt);

    if (review) return {review: {...review, commit: head}};

    return {reason: onHead.length
        ? {code: 'APPROVAL_BEFORE_FORCE_PUSH', message: `The approval of ${onHead.at(-1).login} is older than the last force-push (${forcePushedAt}).`}
        : approvals.nodes.some(({oid}) => oid === head)
            ? {code: 'APPROVAL_SAME_FAMILY', message: `No seat of another model family approved ${head}.`}
            : {code: 'APPROVAL_NOT_ON_HEAD', message: `No approval names ${head}, the newest names ${approvals.nodes.at(-1)?.oid ?? 'nothing'}.`}
    }
}

/**
 * @summary Every stop that stands, in the description, in a comment or in the text of a review. A remark on a line of code is not read.
 *
 * It needs no standing of its writer: who writes one, the author included, wants somebody to look first. And no review lifts
 * it. An approval merges at once here, so "stop, then approve" would merge what its own reviewer wanted to hold. A stop ends
 * when its writer, or the operator, takes the token out of that text. Whoever can write in the repository could do it as well;
 * GitHub shows who edited or deleted a comment, this reader doesn't ask.
 * @param {Object} snapshot The normalized readiness snapshot.
 * @returns {Object[]} Reasons.
 */
function findStops({approvals, approverFacts: {stops, talkComplete}}) {
    const reasons = stops.map(({login, place, token}) => ({code: 'STOP', message: `${login ?? 'A deleted account'} holds it with [${token.toUpperCase()}] in ${place}. Its writer or the operator takes it out there.`}));

    if (!talkComplete || !approvals.available) {
        reasons.push({code: 'TALK_INCOMPLETE', message: 'Not every comment and review was read, so a stop may be missing.'})
    }

    return reasons
}

/**
 * @summary The verdict: strict readiness, and what it leaves to a reader.
 * @param {Object} args
 * @param {String} args.repo `owner/name`
 * @param {Object} args.snapshot The normalized readiness snapshot, with `approverFacts` of {@link readApproverFacts}.
 * @param {Object|undefined} args.familyVerdict The family verdict with its `headApprovals`.
 * @param {Boolean} args.ready Whether strict readiness holds. If not, its own `blockers` say why.
 * @param {Function} args.rest `(method, path)` of the captured operation. The changed files are read only when nothing else refuses.
 * @param {Function} args.readSnapshot Reads the snapshot once more. The count of the files comes from `snapshot`, and pages that
 *     were read one after another belong to it only if nothing moved meanwhile.
 * @returns {Promise<{allowed: Boolean, head: String, review: Object|null, reasons: Object[]}>} `review` is the approval that
 *     counts, `{login, family, submittedAt, commit}`: that seat may merge, bound to `head`. Each reason is `{code, message}`.
 */
export async function resolveApproverMerge({repo, snapshot, familyVerdict, ready, rest, readSnapshot}) {
    const {approverFacts: {changedFiles, defaultBranch}, baseRefName, checks, headRefOid: head, number} = snapshot,
          {review, reason} = findApproval(snapshot, familyVerdict?.headApprovals ?? []),
          reasons          = [...(reason ? [reason] : []), ...findStops(snapshot)],
          running          = checks.nodes.filter(({state}) => state === 'pending').map(({name}) => name);

    if (!ready) {
        reasons.unshift({code: 'NOT_READY', message: 'Strict readiness does not hold, see `blockers`.'})
    } else if (running.length) {
        // Strict readiness waits for the required checks only. What the others will say is not known yet.
        reasons.push({code: 'CHECKS_RUNNING', message: `Still running: ${shorten(running)}.`})
    }
    if (!defaultBranch || baseRefName !== defaultBranch) {
        reasons.push({code: 'BASE_NOT_DEFAULT', message: `The target is '${baseRefName}', the default branch is '${defaultBranch ?? 'unread'}'.`})
    }

    if (!reasons.length) {
        const paths    = await readChangedPaths(rest, `/repos/${repo}/pulls/${number}`, changedFiles),
              governed = paths?.filter(path => GOVERNED_REPOSITORIES.includes(repo) || GOVERNED_PATHS.some(rule => rule.test(path)));

        if (!paths) {
            reasons.push({code: 'PATHS_INCOMPLETE', message: `Not every one of the ${changedFiles ?? 'uncounted'} changed files was read.`})
        } else if (governed.length) {
            reasons.push({code: 'GOVERNED_PATH', message: `Waits for the operator: ${shorten(governed)}.`})
        } else if (!isDeepStrictEqual(await readSnapshot().catch(() => null), snapshot)) {
            reasons.push({code: 'CHANGED_DURING_READ', message: 'The pull request or its target moved while the files were read. Ask again.'})
        }
    }

    return {allowed: !reasons.length, head, review: review ?? null, reasons}
}

export default resolveApproverMerge;
