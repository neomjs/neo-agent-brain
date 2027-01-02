/**
 * @module ai/services/github-workflow/shared/approverMerge
 * @summary Decides whether the seat whose approval counts may merge this very commit, or names what stands in the way.
 *
 * Strict readiness (`validateMergeReady`) speaks to somebody who looks once more before a merge, so an approval of an older
 * commit only advises there. This verdict is for a step that acts on an approval without another look. Nothing is left to
 * judgement: the approval names the commit, every changed path was read, and what could not be read refuses.
 */

import crypto              from 'node:crypto';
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

const
    STAGE_REPO           = 'neomjs/neo-stage',
    STAGE_LOOKS          = 'learn/agentos/looks',
    STAGE_GOVERNED_PATHS = [/^learn\/agentos\/looks\/running\.json$/],
    STAGE_AVATAR         = /^(?:resources\/avatars|buildScripts\/avatar)\//,
    STAGE_SHARED         = file => (file.startsWith('buildScripts/avatar/bust/') || file.startsWith('buildScripts/avatar/figure/')) && !file.endsWith('.md'),
    STAGE_FOLDERS        = {amber_thread: 'emmy', euclid: 'euclid', julia: 'julia', sophie: 'sophie'},
    STAGE_EXCLUDED       = /^(?:julia_courtyard(?:\.mjs|\/)|sophie_room(?:\.mjs|\/)|open_house\/(?:capture\/EmmySettle|euclidCamera|juliaBoothPack)\.mjs)$/,
    STAGE_HEX64          = /^[0-9a-f]{64}$/,
    STAGE_SHEET_SECTION  = /^(?:elements\.[a-zA-Z0-9_-]+|(?:changes|declines|constraints)(?:\[\d+\])?)$/,
    STAGE_RECORD_REF     = /^(?:https:\/\/github\.com\/neomjs\/neo-stage\/(?:issues|discussions|pull)\/\d+(?:#[a-zA-Z0-9_-]+)?|D#\d+#[a-zA-Z0-9_-]+|neo-stage#\d+(?:#[a-zA-Z0-9_-]+)?)$/;

/** @summary Matches two actor handles or names case-insensitively across `neo-<family>-<name>` prefixes. */
const sameStageActor = (a, b) => {
    const norm = s => String(s ?? '').trim().toLowerCase(),
          x    = norm(a),
          y    = norm(b);

    return Boolean(x && y) && (x === y || x.replace(/^neo-[a-z]+-/, '') === y.replace(/^neo-[a-z]+-/, ''))
};

/** @summary Checks scoped intended-difference defence shape so defences never masquerade as handoff releases. */
const hasStageDefenseFields = way => way?.inputsHash !== undefined || way?.forLook !== undefined || way?.sheetEntry !== undefined;

/** @summary Validates `sheetEntry` syntax against the bearer's character sheet or a Stage record anchor. */
const isValidStageSheetEntry = (bearer, entry) => {
    if (typeof entry !== 'string' || !entry.trim()) return false;

    const match = /^resources\/avatars\/([a-z]+)\.sheet\.json#(.+)$/.exec(entry.trim());

    return match ? match[1] === bearer && STAGE_SHEET_SECTION.test(match[2]) : STAGE_RECORD_REF.test(entry.trim())
};

/** @summary Validates a strictly scoped Fold-2 `kind: 'way'` intended-difference defence note. */
const isValidStageDefense = (way, bearer) =>
    way?.kind === 'way' &&
    way.bearer === bearer &&
    way.from === undefined &&
    way.builder === undefined &&
    STAGE_HEX64.test(way.inputsHash ?? '') &&
    typeof way.forLook?.reader === 'string' && Boolean(way.forLook.reader.trim()) &&
    Number.isFinite(Date.parse(way.forLook.date)) &&
    typeof way.forLook.finding === 'string' && way.forLook.finding.trim().length >= 12 &&
    isValidStageSheetEntry(bearer, way.sheetEntry);

/**
 * @summary Selects the tracked Stage files that determine one bearer's rendered head state.
 * @param {String}   name  Lowercase bearer stem, e.g. `sophie`.
 * @param {String[]} paths Repository-relative POSIX paths.
 * @param {Boolean}  route Whether this bearer builds through the shared bust/figure route.
 * @returns {String[]} Lexicographically sorted input paths.
 */
function stageHeadInputs(name, paths, route) {
    const belongs = rel => rel.startsWith(`${name}.`) || rel.startsWith(`${name}-`);

    return paths.filter(file => {
        if (file.startsWith(`${STAGE_LOOKS}/`)) return false;
        if (file.startsWith('resources/avatars/references/')) return belongs(file.slice(29));
        if (file.startsWith('resources/avatars/')) return belongs(file.slice(18));
        if (!file.startsWith('buildScripts/avatar/')) return false;

        const rel = file.slice(20);

        if (route && STAGE_SHARED(file)) return true;
        if (!/\.(?:py|mjs|cpp|h)$/.test(rel) || STAGE_EXCLUDED.test(rel)) return false;

        const top  = rel.split('/')[0],
              base = rel.split('/').at(-1);

        return STAGE_FOLDERS[top] === name || (!STAGE_FOLDERS[top] && base.startsWith(`${name}_`))
    }).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
}

/**
 * @summary Verifies Stage's merge-time avatar look gate on exact head commit blobs purely via GitHub REST.
 * @param {Object}        args
 * @param {String}        args.repo        `owner/name`
 * @param {Number}        args.number      Pull request number.
 * @param {String}        args.head        Exact 40-char head commit SHA.
 * @param {String[]}      args.paths       Complete changed paths of the pull request.
 * @param {String|null}   args.authorLogin Pull request author login.
 * @param {Function}      args.rest        `(method, path)` REST caller.
 * @returns {Promise<Object[]>} Refusal reasons, empty when verified or outside Stage avatar surfaces.
 */
async function checkStageAvatarLooks({repo, number, head, paths, authorLogin, rest}) {
    if (repo !== STAGE_REPO || !paths.some(file => STAGE_AVATAR.test(file))) return [];

    const unreadable = message => [{code: 'STAGE_LOOK_UNREADABLE', message}],
          failed     = message => [{code: 'STAGE_LOOK_GATE_FAILED', message}],
          readJson   = async sha => JSON.parse(Buffer.from((await rest('GET', `/repos/${repo}/git/blobs/${sha}`)).content, 'base64').toString('utf8'));

    let tree;

    try {
        tree = await rest('GET', `/repos/${repo}/git/trees/${head}?recursive=1`)
    } catch {
        return unreadable('Could not read Stage head tree for avatar look verification.')
    }

    if (!Array.isArray(tree?.tree) || tree.truncated) {
        return unreadable('Stage head tree was incomplete or truncated; failing closed.')
    }

    const blobs    = tree.tree.filter(entry => entry?.type === 'blob' && (STAGE_AVATAR.test(entry.path) || entry.path.startsWith(`${STAGE_LOOKS}/`))),
          byPath   = new Map(blobs.map(entry => [entry.path, entry.sha])),
          allPaths = [...byPath.keys()],
          bearers  = allPaths.map(file => /^resources\/avatars\/([a-z]+)\.sheet\.json$/.exec(file)?.[1]).filter(Boolean).sort();

    let running = null;

    if (byPath.has(`${STAGE_LOOKS}/running.json`)) {
        try {
            running = await readJson(byPath.get(`${STAGE_LOOKS}/running.json`))
        } catch {
            return unreadable('Stage learn/agentos/looks/running.json is unreadable.')
        }
    }

    if (running?.stopped && paths.some(STAGE_SHARED)) {
        return failed(`Stage cast stopped: ${running.word}`)
    }

    const onRoute = new Set(allPaths.map(file => /^resources\/avatars\/([a-z]+)\.bust\.json$/.exec(file)?.[1]).filter(Boolean)),
          touched = bearers.filter(name => stageHeadInputs(name, paths, onRoute.has(name)).length > 0);

    if (!touched.length) return [];

    const authors = new Set([authorLogin].filter(Boolean));

    try {
        for (let page = 1; page <= 3; page++) {
            const rows = await rest('GET', `/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`);

            if (!Array.isArray(rows) || (page === 3 && rows.length === 100)) {
                return unreadable('PR commits could not be read completely for Stage cold-look author verification.')
            }

            for (const commit of rows) {
                if (commit?.commit?.author?.name) authors.add(commit.commit.author.name);
                if (commit?.author?.login) authors.add(commit.author.login)
            }

            if (rows.length < 100) break
        }
    } catch {
        return unreadable('Could not read PR commits for Stage cold-look author verification.')
    }

    const authorList = [...authors],
          refuses    = look => (!look.samePerson && look.againstBest !== 'first') || look.againstBest === 'worse' || (look.reader === 'operator' && !look.samePerson),
          isGain     = look => look.samePerson && (look.againstBest === 'first' || look.againstBest === 'closer'),
          newest     = list => list.reduce((a, b) => !a || b.date > a.date ? b : a, null);

    for (const name of touched) {
        if (running?.stopped) {
            return failed(`${name}: ${running.word}`)
        }
        if (running && !running.heads?.includes(name)) {
            return failed(`${name}: rests (running: ${running.heads?.join(', ') || 'none'}).`)
        }

        const inputs = stageHeadInputs(name, allPaths, onRoute.has(name)),
              hash   = inputs.reduce((digest, file) => digest.update(`${byPath.get(file)} ${file}\n`), crypto.createHash('sha256')).digest('hex'),
              prefix = `${STAGE_LOOKS}/${name}/`,
              looks  = [],
              ways   = [];

        for (const file of allPaths.filter(candidate => candidate.startsWith(prefix) && candidate.endsWith('.json'))) {
            let rec;

            try {
                rec = await readJson(byPath.get(file))
            } catch {
                return unreadable(`${file}: unreadable JSON.`)
            }

            if (rec?.kind === 'way') {
                ways.push(rec)
            } else if (
                rec?.bearer === name &&
                typeof rec.reader === 'string' &&
                Number.isFinite(Date.parse(rec.date)) &&
                STAGE_HEX64.test(rec.inputsHash ?? '') &&
                typeof rec.samePerson === 'boolean' &&
                ['first', 'closer', 'same', 'worse'].includes(rec.againstBest) &&
                (rec.reader === 'operator' || (STAGE_HEX64.test(rec.strip?.sha256 ?? '') && STAGE_HEX64.test(rec.codeProof ?? '')))
            ) {
                looks.push(rec)
            } else {
                return unreadable(`${file}: invalid Stage look record.`)
            }
        }

        const leads  = running?.leads ?? [],
              lifted = look => {
                  if (look.reader === 'operator' || look.samePerson) return false;
                  const lookTime = Date.parse(look.date);

                  return ways.some(note =>
                      isValidStageDefense(note, name) &&
                      leads.some(lead => sameStageActor(lead, note.by)) &&
                      !authorList.some(actor => sameStageActor(actor, note.by)) &&
                      !(look.maker && sameStageActor(look.maker, note.by)) &&
                      note.inputsHash === look.inputsHash &&
                      sameStageActor(note.forLook.reader, look.reader) &&
                      Date.parse(note.forLook.date) === lookTime &&
                      Date.parse(note.date) > lookTime
                  )
              },
              onState       = looks.filter(look => look.inputsHash === hash),
              seats         = onState.filter(look => look.reader !== 'operator'),
              verdict       = newest(looks.filter(look => look.reader === 'operator')),
              release       = newest(ways.filter(way => !hasStageDefenseFields(way) && typeof way.from === 'string' && typeof way.builder === 'string' && leads.some(lead => sameStageActor(lead, way.by)))),
              refusedHashes = new Set(looks.filter(refuses).map(look => look.inputsHash)),
              moved         = newest(looks.filter(look => look.inputsHash !== hash && isGain(look) && !refusedHashes.has(look.inputsHash)))?.date ?? '',
              wayActive     = release && release.date > moved ? release : null,
              floor         = wayActive?.date ?? moved,
              misses        = new Set(looks.filter(look => look.date > floor && look.inputsHash !== hash && (refuses(look) || !look.samePerson) && !lifted(look)).map(look => look.model?.sha256?.slice(0, 16) ?? look.inputsHash)),
              hasEarlier    = looks.some(look => look.reader === 'operator' || look.inputsHash !== hash);

        if (verdict && !verdict.samePerson && (!release || release.date <= verdict.date)) {
            return failed(`${name}: operator stopped this head.`)
        }
        if (onState.some(look => (refuses(look) || (!look.samePerson && look.againstBest === 'first' && hasEarlier)) && !lifted(look))) {
            return failed(`${name}: state ${hash.slice(0, 12)} was refused or left the first defect standing.`)
        }
        if (misses.size >= 2) {
            return failed(`${name}: stuck after ${misses.size} misses; a lead must assign a new approach and builder.`)
        }
        if (wayActive?.builder && !authorList.some(actor => sameStageActor(actor, wayActive.builder))) {
            return failed(`${name}: ${wayActive.by} assigned this head to ${wayActive.builder}.`)
        }

        const hasCold = seats.some(look => {
            const at       = Date.parse(look.date),
                  dayStart = new Date(at).setUTCHours(0, 0, 0, 0);

            return look.cold === true &&
                seats.some(other => !sameStageActor(other.reader, look.reader)) &&
                !authorList.some(actor => sameStageActor(actor, look.reader)) &&
                !looks.some(other => other.inputsHash === hash
                    ? (other.maker && sameStageActor(other.maker, look.reader))
                    : (Date.parse(other.date) >= dayStart && Date.parse(other.date) < at && sameStageActor(other.reader, look.reader)))
        });

        if (!hasCold) {
            return failed(`${name}: head ${hash.slice(0, 12)} lacks a valid non-author cold look.`)
        }
    }

    return []
}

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
              governed = paths?.filter(file =>
                  GOVERNED_REPOSITORIES.includes(repo) ||
                  GOVERNED_PATHS.some(rule => rule.test(file)) ||
                  (repo === STAGE_REPO && STAGE_GOVERNED_PATHS.some(rule => rule.test(file)))
              );

        if (!paths) {
            reasons.push({code: 'PATHS_INCOMPLETE', message: `Not every one of the ${changedFiles ?? 'uncounted'} changed files was read.`})
        } else if (governed.length) {
            reasons.push({code: 'GOVERNED_PATH', message: `Waits for the operator: ${shorten(governed)}.`})
        } else {
            reasons.push(...await checkStageAvatarLooks({
                repo,
                number,
                head,
                paths,
                authorLogin: snapshot.authorLogin ?? null,
                rest
            }));
            if (!reasons.length && !isDeepStrictEqual(await readSnapshot().catch(() => null), snapshot)) {
                reasons.push({code: 'CHANGED_DURING_READ', message: 'The pull request or its target moved while the files were read. Ask again.'})
            }
        }
    }

    return {allowed: !reasons.length, head, review: review ?? null, reasons}
}

export default resolveApproverMerge;
