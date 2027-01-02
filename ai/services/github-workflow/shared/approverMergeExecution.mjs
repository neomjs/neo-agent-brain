/**
 * @module ai/services/github-workflow/shared/approverMergeExecution
 * @summary Executes commit-pinned approver auto-merge (post-approval and same-head re-check)
 * behind a two-layer, two-point live kill-switch and strict live readiness verification.
 *
 * This module sits on the governed path `/^ai\/services\/github-workflow\/shared\/approver[^/]*\.mjs$/`,
 * so any pull request that modifies it waits for the human operator. It consumes `readiness.approverMerge`
 * verbatim (`STOP` / `TALK_INCOMPLETE` from `approverMerge.mjs`) without locally parsing or clearing
 * `[MERGE_HOLD]` tokens, never throws out of a committed approval mutation, and pins every `PUT /merge`
 * to the verified head commit SHA.
 *
 * Kill-switch hierarchy (checked at entry AND immediately before `PUT /merge`, zero caching):
 * 1. Per-seat reactive AiConfig leaf (`aiConfig.pullRequest.approverMergeEnabled`, `NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED`)
 *    evaluated via `aiConfig.refreshEnv()` — `false` returns `APPROVER_MERGE_DISABLED` with zero API calls.
 * 2. Live org-wide GitHub repository variable `NEO_APPROVER_MERGE_ENABLED` on `neomjs/neo-agent-brain`
 *    read uncached via the bound REST client — fails closed (`APPROVER_MERGE_SWITCH_OFF` unless value is `'on'`;
 *    `APPROVER_MERGE_SWITCH_UNREADABLE` on any non-404 read failure).
 */

import aiConfig from '../../../mcp/server/github-workflow/config.mjs';

/**
 * Repository owning the org-wide live approver auto-merge variable.
 * @type {String}
 */
export const APPROVER_MERGE_SWITCH_REPO = 'neomjs/neo-agent-brain';

/**
 * GitHub Actions repository variable name controlling org-wide approver auto-merge.
 * Only the exact value `'on'` (case-insensitive, trimmed) opens the door.
 * @type {String}
 */
export const APPROVER_MERGE_SWITCH_VARIABLE = 'NEO_APPROVER_MERGE_ENABLED';

/**
 * Bound REST path for the uncached org-wide approver-merge variable read.
 * @type {String}
 */
export const APPROVER_MERGE_SWITCH_PATH = `/repos/${APPROVER_MERGE_SWITCH_REPO}/actions/variables/${APPROVER_MERGE_SWITCH_VARIABLE}`;

/**
 * Bounded read-after-write retry delays (milliseconds) for same-head eventual-consistency lag
 * immediately after `ADD_PULL_REQUEST_REVIEW` commits (max 4 total reads: initial + 3 retries).
 * @type {ReadonlyArray<Number>}
 */
export const READ_AFTER_WRITE_RETRY_DELAYS_MS = Object.freeze([350, 850, 1500]);

/**
 * Deterministic `approverMerge.reasons` codes that must stop immediately with zero retries.
 * Aligned verbatim with `approverMerge.mjs` (`STOP`, `TALK_INCOMPLETE`, `CHECKS_RUNNING`).
 * @type {Readonly<Set<String>>}
 */
const DETERMINISTIC_APPROVER_REFUSAL_CODES = Object.freeze(new Set([
    'GOVERNED_PATH',
    'BASE_NOT_DEFAULT',
    'STOP',
    'TALK_INCOMPLETE',
    'CHECKS_RUNNING',
    'APPROVAL_BEFORE_FORCE_PUSH',
    'APPROVAL_SAME_FAMILY',
    'PATHS_INCOMPLETE',
    'FORCE_PUSHES_UNREAD'
]));

/**
 * Deterministic strict-readiness blocker codes that represent non-lag conditions (zero retries).
 * @type {Readonly<Set<String>>}
 */
const DETERMINISTIC_BLOCKER_CODES = Object.freeze(new Set([
    'FAILING',
    'PENDING',
    'SKIPPED',
    'NOT_APPLICABLE',
    'ABSENT_REQUIRED',
    'NON_REQUIRED_CHECK_FAILING',
    'EMITTED_CONTEXTS_UNREADABLE',
    'REVIEW_REQUESTS_UNREADABLE',
    'REQUIRED_SET_UNREADABLE',
    'PR_SOURCE_UNREADABLE',
    'PR_NOT_FOUND',
    'IDENTITY_BINDING_MISSING',
    'GITHUB_SOURCE_UNBOUND',
    'family-evidence-unavailable',
    'family-source-unavailable'
]));

/**
 * Identity error codes thrown by viewer assertion/acquisition that map directly to `VIEWER_MISMATCH`.
 * @type {Readonly<Set<String>>}
 */
const VIEWER_MISMATCH_ERROR_CODES = Object.freeze(new Set([
    'GITHUB_IDENTITY_MISMATCH',
    'GITHUB_MEMORY_CORE_IDENTITY_MISMATCH',
    'GITHUB_VIEWER_MISMATCH',
    'GITHUB_VIEWER_UNBOUND',
    'GITHUB_VIEWER_UNRESOLVED',
    'GITHUB_IDENTITY_UNRESOLVED',
    'GITHUB_IDENTITY_ASSERTION_FAILED'
]));

/**
 * @summary Evaluates the live per-seat reactive AiConfig kill-switch via `aiConfig.refreshEnv()`.
 * @returns {Boolean}
 */
function defaultIsEnabled() {
    aiConfig.refreshEnv();
    return aiConfig.pullRequest.approverMergeEnabled === true;
}

/**
 * @summary Default async sleep seam for bounded read-after-write retries.
 * @param {Number} delayMs Milliseconds to wait.
 * @returns {Promise<void>}
 */
function defaultWaitFn(delayMs) {
    return new Promise(resolve => setTimeout(resolve, delayMs));
}

/**
 * @summary Extracts branch-deletion coordinates from a GitHub REST pull-request payload.
 *
 * Returns `isCrossRepository: null` when repository identity is absent so callers never issue a
 * branch delete without positive same-repository proof.
 *
 * @param {Object|String|null|undefined} response Raw REST pull-request payload or JSON string.
 * @returns {{headRefName: String|null, isCrossRepository: Boolean|null, deleteBranchOnMerge: Boolean|null}}
 */
export function parsePullRequestBranchContext(response) {
    let parsed = response;

    if (typeof response === 'string') {
        try {
            parsed = JSON.parse(response);
        } catch {
            return {headRefName: null, isCrossRepository: null, deleteBranchOnMerge: null};
        }
    }

    const headRefName         = typeof parsed?.head?.ref === 'string' && parsed.head.ref.length > 0 ? parsed.head.ref : null,
          headRepo            = parsed?.head?.repo,
          baseRepo            = parsed?.base?.repo,
          deleteBranchOnMerge = typeof baseRepo?.delete_branch_on_merge === 'boolean' ? baseRepo.delete_branch_on_merge : null;

    let isCrossRepository = null;

    if (headRepo === null) {
        isCrossRepository = true;
    } else if (typeof headRepo?.full_name === 'string' && typeof baseRepo?.full_name === 'string') {
        isCrossRepository = headRepo.full_name.toLowerCase() !== baseRepo.full_name.toLowerCase();
    } else if (headRepo?.id != null && baseRepo?.id != null) {
        isCrossRepository = headRepo.id !== baseRepo.id;
    }

    return {headRefName, isCrossRepository, deleteBranchOnMerge};
}

/**
 * @summary Extracts a 3-digit HTTP status code from a REST transport error, if present.
 * @param {*} error Caught error value.
 * @returns {Number|null}
 * @private
 */
function extractHttpStatus(error) {
    for (const candidate of [error?.status, error?.statusCode, error?.response?.status]) {
        if (Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
            return candidate;
        }
    }

    const message = typeof error?.message === 'string' ? error.message : '',
          match   = message.match(/(?:->|\bHTTP)\s*(\d{3})\b/i);

    return match ? Number(match[1]) : null;
}

/**
 * @summary Reads the live uncached org-wide GitHub repository variable kill-switch and fails closed.
 *
 * Only a response whose string `value` trims and lowercases to `'on'` allows merge execution.
 * A missing variable (`404`) or any other value returns `APPROVER_MERGE_SWITCH_OFF`; any non-404
 * transport or permission failure returns `APPROVER_MERGE_SWITCH_UNREADABLE`.
 *
 * @param {Object} options
 * @param {Function|undefined} options.rest Bound GitHub REST client.
 * @param {Function|undefined} options.readRemoteSwitch Optional injected switch reader seam for tests.
 * @returns {Promise<{open: Boolean, reason: {code: String, message: String}|null}>}
 * @private
 */
async function readLiveRemoteSwitch({rest, readRemoteSwitch}) {
    let response;

    try {
        response = typeof readRemoteSwitch === 'function'
            ? await readRemoteSwitch()
            : await rest('GET', APPROVER_MERGE_SWITCH_PATH);
    } catch (error) {
        const status = extractHttpStatus(error);

        if (status === 404) {
            return {
                open  : false,
                reason: {
                    code   : 'APPROVER_MERGE_SWITCH_OFF',
                    message: `Repository variable ${APPROVER_MERGE_SWITCH_VARIABLE} on ${APPROVER_MERGE_SWITCH_REPO} is absent (HTTP 404); failing closed.`
                }
            };
        }

        return {
            open  : false,
            reason: {
                code   : 'APPROVER_MERGE_SWITCH_UNREADABLE',
                message: `Could not read repository variable ${APPROVER_MERGE_SWITCH_VARIABLE} on ${APPROVER_MERGE_SWITCH_REPO}: ${error?.message || 'request failed'}.`
            }
        };
    }

    const value = typeof response?.value === 'string' ? response.value.trim().toLowerCase() : null;

    if (value === 'on') {
        return {open: true, reason: null};
    }

    return {
        open  : false,
        reason: {
            code   : 'APPROVER_MERGE_SWITCH_OFF',
            message: `Repository variable ${APPROVER_MERGE_SWITCH_VARIABLE} on ${APPROVER_MERGE_SWITCH_REPO} is ${JSON.stringify(response?.value ?? null)}, not 'on'; failing closed.`
        }
    };
}

/**
 * @summary Evaluates the local per-seat reactive AiConfig kill-switch cleanly without throwing.
 * @param {Function} isEnabled Live switch evaluator.
 * @param {String}   stage     Human-readable stage label (`'entry'` or `'pre-merge'`).
 * @returns {Promise<{open: Boolean, reason: {code: String, message: String}|null}>}
 * @private
 */
async function readLocalSwitch(isEnabled, stage) {
    let enabled;

    try {
        enabled = Boolean(await isEnabled());
    } catch (error) {
        return {
            open  : false,
            reason: {
                code   : 'APPROVER_MERGE_CONFIG_ERROR',
                message: `Could not evaluate approver-merge switch (${stage}): ${error.message}`
            }
        };
    }

    if (enabled) {
        return {open: true, reason: null};
    }

    return {
        open  : false,
        reason: {
            code   : 'APPROVER_MERGE_DISABLED',
            message: stage === 'pre-merge'
                ? 'Approver auto-merge was disabled before merge execution (NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED=false).'
                : 'Approver auto-merge is disabled (NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED=false).'
        }
    };
}

/**
 * @summary Maps a `PUT /merge` REST failure into a stable machine-readable reason code.
 * @param {*} error Caught REST error.
 * @returns {{code: String, message: String}}
 * @private
 */
function mapMergeErrorReason(error) {
    const status  = extractHttpStatus(error),
          detail  = error?.message || 'GitHub REST merge request failed.',
          codeMap = {
              403: 'MERGE_FORBIDDEN',
              405: 'MERGE_NOT_ALLOWED',
              409: 'MERGE_HEAD_CONFLICT',
              422: 'MERGE_VALIDATION_FAILED'
          };

    return {
        code   : codeMap[status] ?? 'MERGE_REQUEST_FAILED',
        message: detail
    };
}

/**
 * @summary Deduplicates `{code, message}` reason arrays while preserving first-seen order.
 * @param {Array<{code: String, message: String}>} items Candidate reasons.
 * @returns {Array<{code: String, message: String}>}
 * @private
 */
function deduplicateReasons(items) {
    const seen   = new Set(),
          result = [];

    for (const item of items) {
        if (!item || typeof item.code !== 'string' || !item.code) continue;

        const message = typeof item.message === 'string' ? item.message : '',
              key     = `${item.code}\u0000${message}`;

        if (!seen.has(key)) {
            seen.add(key);
            result.push({code: item.code, message});
        }
    }

    return result;
}

/**
 * @summary Projects `stopObserved` solely from `readiness.approverMerge.reasons` without local token parsing.
 * @param {Object|null|undefined} readiness Live readiness projection.
 * @returns {Boolean|null} `true` on `STOP`, `null` on `TALK_INCOMPLETE` or unreadable, `false` when read cleanly with no stop.
 * @private
 */
function resolveStopObserved(readiness) {
    const reasons = readiness?.approverMerge?.reasons;

    if (!Array.isArray(reasons)) {
        return null;
    }

    const codes = new Set(reasons.map(item => item?.code).filter(Boolean));

    if (codes.has('STOP')) {
        return true;
    }

    if (codes.has('TALK_INCOMPLETE')) {
        return null;
    }

    return false;
}

/**
 * @summary Expands `approverMerge.reasons` by appending concrete deduplicated `readiness.blockers`
 * whenever `NOT_READY` is present or `approverMerge` was not computed.
 * @param {Object|null|undefined} readiness Live readiness projection.
 * @returns {Array<{code: String, message: String}>}
 * @private
 */
function expandReadinessReasons(readiness) {
    const approverReasons = Array.isArray(readiness?.approverMerge?.reasons) ? readiness.approverMerge.reasons : [],
          blockers        = Array.isArray(readiness?.blockers) ? readiness.blockers : [],
          hasNotReady     = approverReasons.some(item => item?.code === 'NOT_READY');

    if (approverReasons.length === 0) {
        return deduplicateReasons(blockers);
    }

    return hasNotReady
        ? deduplicateReasons([...approverReasons, ...blockers])
        : deduplicateReasons(approverReasons);
}

/**
 * @summary Produces a concise human-readable summary naming the outcome, blocker, and clearing actor.
 * @param {Object} options
 * @param {'approval'|'recheck'} options.mode
 * @param {Number} options.prNumber
 * @param {Boolean} options.merged
 * @param {String|null} options.sha
 * @param {String|null} options.head
 * @param {Boolean|'repo-managed'|null} options.branchDeleted
 * @param {Array<{code: String, message: String}>} options.reasons
 * @returns {String}
 * @private
 */
function buildSummary({mode, prNumber, merged, alreadyMerged = false, mergedBy = null, sha, head, branchDeleted, reasons}) {
    if (merged) {
        const shaNote = sha ? ` at ${sha.slice(0, 12)}` : '';

        if (alreadyMerged) {
            const prefix = mode === 'recheck' ? 'Re-check observed' : 'Approval recorded;';
            const byNote = mergedBy ? ` by @${mergedBy}` : '';

            return `${prefix} PR #${prNumber} is already merged${shaNote}${byNote}.`;
        }

        const prefix     = mode === 'recheck' ? 'Re-check passed' : 'Approval recorded',
              branchNote = branchDeleted === 'repo-managed'
                  ? '; branch deletion is repo-managed'
                  : branchDeleted === true
                      ? '; head branch deleted'
                      : branchDeleted === false
                          ? '; head branch deletion failed (non-fatal)'
                          : '';

        return `${prefix} and PR #${prNumber} squash-merged${shaNote} (head ${(head || '').slice(0, 12)})${branchNote}.`;
    }

    const prefix = mode === 'recheck' ? 'Re-check stopped; PR left open.' : 'Approval recorded; PR left open.',
          codes  = new Set(reasons.map(item => item.code)),
          detail = (() => {
              if (codes.has('APPROVAL_HEAD_SHA_REQUIRED')) {
                  return `manage_pr_review omitted head_sha, so auto-merge did not run; verify commit ${(head || '').slice(0, 12) || 'head'} and run merge_approved_pull_request to merge.`;
              }
              if (codes.has('APPROVER_MERGE_DISABLED')) {
                  return 'Per-seat approver auto-merge is disabled; the operator can re-enable NEO_MCP_GITHUB_APPROVER_MERGE_ENABLED or merge manually.';
              }
              if (codes.has('APPROVER_MERGE_SWITCH_OFF')) {
                  return `Org-wide approver-merge switch (${APPROVER_MERGE_SWITCH_REPO} variable ${APPROVER_MERGE_SWITCH_VARIABLE}) is off or absent; the operator can set it to 'on' or merge manually.`;
              }
              if (codes.has('APPROVER_MERGE_SWITCH_UNREADABLE')) {
                  return `Org-wide approver-merge switch (${APPROVER_MERGE_SWITCH_REPO} variable ${APPROVER_MERGE_SWITCH_VARIABLE}) could not be read; failing closed until readable or the operator merges.`;
              }
              if (codes.has('HEAD_CHANGED_AFTER_APPROVAL')) {
                  return 'PR head moved after approval; a cross-family reviewer must re-review and approve the new head.';
              }
              if (codes.has('MERGE_HEAD_CONFLICT')) {
                  return 'PR head moved before merge (HTTP 409); a cross-family reviewer must re-review and approve the new head.';
              }
              if (codes.has('VIEWER_MISMATCH') || codes.has('VIEWER_NOT_QUALIFYING_APPROVER')) {
                  return 'Authenticated seat does not hold a qualifying cross-family approval for this head; a qualifying approver or operator can merge.';
              }
              if (codes.has('GOVERNED_PATH')) {
                  return 'Changed governed path(s) wait for the human operator (@tobiu) to review and merge.';
              }
              if (codes.has('BASE_NOT_DEFAULT')) {
                  return 'PR targets a non-default branch; the PR author can retarget to the default branch or the operator can merge.';
              }
              if (codes.has('STOP')) {
                  return 'Active [MERGE_HOLD] stop stands; whoever wrote it (or the operator) must remove the hold token from that description, comment, or review.';
              }
              if (codes.has('TALK_INCOMPLETE')) {
                  return 'Not every comment and review was read, so a stop may be missing; the operator or reviewer must inspect the full thread before merging.';
              }
              if (codes.has('APPROVAL_BEFORE_FORCE_PUSH')) {
                  return 'Approval predates the latest force-push; a cross-family reviewer must re-approve this head.';
              }
              if (codes.has('APPROVAL_SAME_FAMILY')) {
                  return 'Only same-family approval stands on this head; a reviewer from another model family must approve.';
              }
              if (codes.has('PATHS_INCOMPLETE') || codes.has('FORCE_PUSHES_UNREAD')) {
                  return 'Required PR metadata was incomplete; retry merge_approved_pull_request or ask the operator to merge.';
              }
              if (codes.has('CHECKS_RUNNING')) {
                  const running = reasons.find(item => item.code === 'CHECKS_RUNNING')?.message || 'Checks are still running.';
                  return `${running} Do not poll; run merge_approved_pull_request once those checks finish.`;
              }
              if (codes.has('CHANGED_DURING_READ')) {
                  return 'The pull request or its target moved while the files were read; run merge_approved_pull_request once settled.';
              }
              if (codes.has('APPROVAL_NOT_OBSERVED') || codes.has('SOURCE_CHANGED_DURING_READ') || codes.has('APPROVAL_NOT_ON_HEAD')) {
                  return 'Live readiness did not yet observe the standing approval on this head; run merge_approved_pull_request once GitHub settles.';
              }
              if (codes.has('MERGE_NOT_ALLOWED')) {
                  return 'GitHub refused squash merge (HTTP 405); the PR author or operator must clear the branch rule or repository restriction.';
              }
              if (codes.has('MERGE_FORBIDDEN')) {
                  return 'GitHub denied merge permission (HTTP 403); the operator or a seat with merge permission must merge.';
              }
              if (codes.has('MERGE_VALIDATION_FAILED') || codes.has('MERGE_RESPONSE_UNVERIFIABLE') || codes.has('MERGE_REQUEST_FAILED')) {
                  return 'GitHub merge execution could not be confirmed; inspect live PR state before retrying or asking the operator.';
              }

              const concrete = reasons.find(item => item.code !== 'NOT_READY') ?? reasons[0],
                    msg      = concrete?.message || '';

              if (msg.includes('outstanding requested reviewer')) {
                  return `Waiting on pending requested reviewer(s) (${msg}); each requested reviewer can submit a review or the PR author can unrequest them.`;
              }
              if (msg.includes('CHANGES_REQUESTED')) {
                  return 'Active CHANGES_REQUESTED review stands; the requesting reviewer must approve or dismiss after fixes.';
              }
              if (codes.has('NON_REQUIRED_CHECK_FAILING') || codes.has('FAILING') || codes.has('PENDING') || msg.includes('CI checks') || msg.includes('non-required check')) {
                  return `Waiting on CI checks (${msg}); the PR author can fix or wait for checks, then run merge_approved_pull_request.`;
              }
              if (msg.includes('mergeStateStatus')) {
                  return `Waiting on clean mergeability (${msg}); the PR author can rebase or resolve conflicts.`;
              }

              return msg
                  ? `Waiting on: ${msg} Resolve the blocker(s), then retry merge_approved_pull_request or ask the operator.`
                  : 'Waiting on strict merge-readiness blockers; resolve them and retry merge_approved_pull_request or ask the operator.';
          })();

    return `${prefix} ${detail}`;
}

/**
 * @summary Constructs the canonical structured receipt returned by {@link executeApproverMerge}.
 * @param {Object} options Receipt fields.
 * @returns {Object} Structured approver-merge receipt.
 * @private
 */
function buildReceipt({
    mode,
    prNumber,
    readiness = null,
    attempted = false,
    merged = false,
    alreadyMerged = false,
    mergedBy = null,
    sha = null,
    head = null,
    branchDeleted = null,
    attempts = 0,
    reasons = []
}) {
    const resolvedHead   = head ?? readiness?.head ?? null,
          resolvedReview = readiness?.approverMerge?.review ?? null,
          dedupedReasons = deduplicateReasons(reasons);

    return {
        attempted,
        merged,
        sha,
        head         : resolvedHead,
        branchDeleted,
        mergedBy     : mergedBy ?? null,
        review       : resolvedReview ? {...resolvedReview} : null,
        stopObserved : resolveStopObserved(readiness),
        checksVerdict: readiness?.checksVerdict ?? null,
        attempts,
        reasons      : dedupedReasons,
        summary      : buildSummary({
            mode,
            prNumber,
            merged,
            alreadyMerged,
            mergedBy: mergedBy ?? null,
            sha,
            head    : resolvedHead,
            branchDeleted,
            reasons : dedupedReasons
        })
    };
}

/**
 * @summary Builds the non-merge receipt returned when `manage_pr_review` (`APPROVED`) omits
 * `head_sha`, recording the approval without running auto-merge and pointing to `merge_approved_pull_request`.
 * @param {Object} options
 * @param {Number} options.prNumber Pull request number.
 * @param {String|null} options.head Live commit SHA captured on the submitted approval.
 * @returns {Object} Canonical approver-merge receipt.
 */
export function buildHeadShaRequiredReceipt({prNumber, head = null}) {
    return buildReceipt({
        mode    : 'approval',
        prNumber,
        head,
        attempts: 0,
        reasons : [{
            code   : 'APPROVAL_HEAD_SHA_REQUIRED',
            message: 'manage_pr_review APPROVED omitted head_sha, so auto-merge did not run. Pass head_sha matching the reviewed commit, or run merge_approved_pull_request({pr_number, head_sha}) after verifying the approved head.'
        }]
    });
}

/**
 * @summary Detects whether a live readiness observation already reports the pull request as merged.
 * @param {Object|null|undefined} readiness
 * @returns {Boolean}
 * @private
 */
function isReadinessAlreadyMerged(readiness) {
    if (!readiness) return false;
    if (readiness.state === 'MERGED' || readiness.mergedAt != null) return true;

    return Array.isArray(readiness.blockers) &&
        readiness.blockers.some(item => String(item?.message || '').includes("state is 'MERGED'"));
}

/**
 * @summary Reads the live pull request once via REST to reconcile whether GitHub actually merged it
 * (e.g. after a lost 502/network answer on `PUT /merge` or a concurrent merge by another actor).
 * @param {Object} options
 * @param {String} options.owner
 * @param {String} options.repo
 * @param {Number} options.prNumber
 * @param {Function} options.rest
 * @returns {Promise<{merged: Boolean, sha: String|null, headSha: String|null, mergedBy: String|null}|null>}
 * @private
 */
async function reconcileLivePullRequestMergeState({owner, repo, prNumber, rest}) {
    if (typeof rest !== 'function') return null;

    try {
        const pr = await rest('GET', `/repos/${owner}/${repo}/pulls/${prNumber}`);

        if (!pr || typeof pr !== 'object') return null;

        return {
            merged  : pr.merged === true,
            sha     : typeof pr.merge_commit_sha === 'string' && pr.merge_commit_sha.length > 0 ? pr.merge_commit_sha : null,
            headSha : typeof pr.head?.sha === 'string' && pr.head.sha.length > 0 ? pr.head.sha : null,
            mergedBy: typeof pr.merged_by?.login === 'string' && pr.merged_by.login.trim().length > 0 ? pr.merged_by.login.trim() : null
        };
    } catch {
        return null;
    }
}

/**
 * @summary Extracts the admitted cross-family approver logins from `approverMerge`.
 *
 * Reads `approver.qualifyingLogins` when present as an array (failing closed on an explicit empty
 * array), falling back to `[approver.review.login]` only when a legacy payload omits `qualifyingLogins`.
 *
 * @param {Object|null|undefined} approver `readiness.approverMerge` projection.
 * @returns {String[]} Trimmed qualifying approver logins.
 * @private
 */
function getQualifyingApproverLogins(approver) {
    if (Array.isArray(approver?.qualifyingLogins)) {
        return approver.qualifyingLogins
            .filter(login => typeof login === 'string' && login.trim().length > 0)
            .map(login => login.trim());
    }

    return typeof approver?.review?.login === 'string' && approver.review.login.trim().length > 0
        ? [approver.review.login.trim()]
        : [];
}

/**
 * @summary Checks case-insensitively whether the authenticated viewer holds a qualifying approval on head.
 * @param {Object|null|undefined} approver `readiness.approverMerge` projection.
 * @param {String} viewerLoginLower Lowercased authenticated viewer login.
 * @returns {Boolean}
 * @private
 */
function isQualifyingApproverViewer(approver, viewerLoginLower) {
    if (!viewerLoginLower) return false;

    return getQualifyingApproverLogins(approver)
        .some(login => login.toLowerCase() === viewerLoginLower);
}

/**
 * @summary Evaluates whether a live readiness observation passes the strict post-read gate.
 * @param {Object} options
 * @param {Object|null|undefined} options.readiness
 * @param {String} options.verifiedCommitOid
 * @param {String} options.viewerLoginLower
 * @returns {Boolean}
 * @private
 */
function passesStrictPostReadGate({readiness, verifiedCommitOid, viewerLoginLower}) {
    if (!readiness || !viewerLoginLower) return false;

    const acqViewer = readiness.acquisition?.viewer?.login,
          principal = readiness.principals?.githubLogin,
          approver  = readiness.approverMerge;

    if (acqViewer && acqViewer.toLowerCase() !== viewerLoginLower) return false;
    if (principal && principal.toLowerCase() !== viewerLoginLower) return false;

    return readiness.verdict === 'merge-ready-observed' &&
        readiness.head === verifiedCommitOid &&
        approver?.allowed === true &&
        approver.head === verifiedCommitOid &&
        isQualifyingApproverViewer(approver, viewerLoginLower) &&
        approver.review?.commit === verifiedCommitOid;
}

/**
 * @summary Determines whether a non-passing readiness observation reflects deterministic non-lag
 * blockers (zero retries) or retryable same-head read-after-write lag.
 *
 * @param {Object} options
 * @param {'approval'|'recheck'} options.mode
 * @param {Object} options.readiness
 * @param {String} options.verifiedCommitOid
 * @param {String} options.viewerLoginLower
 * @param {Object|null} options.submittedReview
 * @returns {{retry: Boolean, lagKind: 'source-changed'|'approval-lag'|null, reasons: Array<{code: String, message: String}>}}
 * @private
 */
function classifyNonPassingReadiness({mode, readiness, verifiedCommitOid, viewerLoginLower, submittedReview}) {
    const blockers        = Array.isArray(readiness?.blockers) ? readiness.blockers : [],
          approver        = readiness?.approverMerge,
          approverReasons = Array.isArray(approver?.reasons) ? approver.reasons : [],
          approverCodes   = new Set(approverReasons.map(item => item?.code).filter(Boolean)),
          blockerCodes    = new Set(blockers.map(item => item?.code).filter(Boolean)),
          acqViewer       = readiness?.acquisition?.viewer?.login,
          principalLogin  = readiness?.principals?.githubLogin;

    // 1. Viewer mismatch — stop immediately.
    const viewerMismatchBlocker = blockers.find(item => item?.code === 'GITHUB_VIEWER_MISMATCH');

    if (!viewerLoginLower || viewerMismatchBlocker ||
        (acqViewer && acqViewer.toLowerCase() !== viewerLoginLower) ||
        (principalLogin && principalLogin.toLowerCase() !== viewerLoginLower)) {
        return {
            retry  : false,
            lagKind: null,
            reasons: [{
                code   : 'VIEWER_MISMATCH',
                message: viewerMismatchBlocker?.message ||
                    `Captured readiness viewer (${acqViewer || principalLogin || 'none'}) does not match authenticated approver (${viewerLoginLower || 'none'}).`
            }]
        };
    }

    // 2. SOURCE_CHANGED_DURING_READ — retry ONLY when BOTH initial.head and final.head match verifiedCommitOid.
    if (blockerCodes.has('SOURCE_CHANGED_DURING_READ')) {
        const initialHead = readiness?.source?.initial?.head,
              finalHead   = readiness?.source?.final?.head;

        if ((initialHead && initialHead !== verifiedCommitOid) || (finalHead && finalHead !== verifiedCommitOid)) {
            const observed = finalHead && finalHead !== verifiedCommitOid ? finalHead : initialHead;

            return {
                retry  : false,
                lagKind: null,
                reasons: [{
                    code   : 'HEAD_CHANGED_AFTER_APPROVAL',
                    message: `PR head moved to ${observed} during readiness read (approved commit was ${verifiedCommitOid}).`
                }]
            };
        }

        if (initialHead === verifiedCommitOid && finalHead === verifiedCommitOid) {
            return {
                retry  : mode === 'approval',
                lagKind: 'source-changed',
                reasons: deduplicateReasons(blockers)
            };
        }

        return {retry: false, lagKind: null, reasons: deduplicateReasons(blockers)};
    }

    // 3. Direct head drift — stop immediately.
    if ((readiness?.head && readiness.head !== verifiedCommitOid) ||
        (approver?.head && approver.head !== verifiedCommitOid)) {
        const observed = readiness?.head && readiness.head !== verifiedCommitOid ? readiness.head : approver.head;

        return {
            retry  : false,
            lagKind: null,
            reasons: [{
                code   : 'HEAD_CHANGED_AFTER_APPROVAL',
                message: `PR head moved to ${observed} after approval on ${verifiedCommitOid}.`
            }]
        };
    }

    // 4. Other unavailable verdicts (family-evidence-unavailable, identity binding, unreadable source) — stop immediately.
    if (readiness?.verdict === 'unavailable') {
        return {retry: false, lagKind: null, reasons: expandReadinessReasons(readiness)};
    }

    // 5. Deterministic approverMerge reasons — stop immediately.
    if ([...approverCodes].some(code => DETERMINISTIC_APPROVER_REFUSAL_CODES.has(code))) {
        return {retry: false, lagKind: null, reasons: expandReadinessReasons(readiness)};
    }

    // 6. Deterministic non-lag strict blockers — stop immediately.
    const reviewRequests     = readiness?.reviewRequests,
          otherPendingReview = Array.isArray(reviewRequests) &&
              reviewRequests.some(login => typeof login !== 'string' || login.toLowerCase() !== viewerLoginLower),
          viewerStillPending = Array.isArray(reviewRequests) &&
              reviewRequests.some(login => typeof login === 'string' && login.toLowerCase() === viewerLoginLower),
          mergeStateBlocked  = readiness?.mergeStateStatus != null &&
              readiness.mergeStateStatus !== 'CLEAN' &&
              readiness.mergeStateStatus !== 'UNSTABLE' &&
              !(readiness.mergeStateStatus === 'BLOCKED' && readiness.reviewDecision !== 'APPROVED'),
          checksNotGreen     = readiness?.checksGreen === false ||
              (readiness?.checksVerdict != null && readiness.checksVerdict !== 'green' && readiness.checksVerdict !== 'none'),
          nonLagBlockerText  = blockers.some(item => {
              const msg = String(item?.message || '');

              return DETERMINISTIC_BLOCKER_CODES.has(item?.code) ||
                  msg.includes('CHANGES_REQUESTED') ||
                  msg.includes('reviewer hold') ||
                  msg.includes('reviewer-hold') ||
                  msg.includes('cross-family evidence is unavailable') ||
                  msg.includes('non-required check') ||
                  msg.includes('not all required CI checks') ||
                  msg.includes('checksGreen');
          });

    if (readiness?.state && readiness.state !== 'OPEN' ||
        readiness?.mergedAt != null ||
        readiness?.reviewDecision === 'CHANGES_REQUESTED' ||
        reviewRequests === null ||
        otherPendingReview ||
        mergeStateBlocked ||
        checksNotGreen ||
        nonLagBlockerText) {
        return {retry: false, lagKind: null, reasons: expandReadinessReasons(readiness)};
    }

    // 7. Same-head read-after-write lag signals (own-approval lag or `CHANGED_DURING_READ` file-page movement).
    if (mode === 'approval' && approverCodes.has('CHANGED_DURING_READ')) {
        return {
            retry  : true,
            lagKind: 'source-changed',
            reasons: expandReadinessReasons(readiness)
        };
    }

    const olderReviewLag = Boolean(
        submittedReview?.submittedAt &&
        approver?.review?.submittedAt &&
        approver.review.submittedAt < submittedReview.submittedAt &&
        !isQualifyingApproverViewer(approver, viewerLoginLower)
    );
    const hasApprovalLag = approverCodes.has('APPROVAL_NOT_ON_HEAD') || viewerStillPending || olderReviewLag;

    if (mode === 'approval' && hasApprovalLag) {
        return {
            retry  : true,
            lagKind: 'approval-lag',
            reasons: expandReadinessReasons(readiness)
        };
    }

    // 8. Qualifying approver mismatch or commit mismatch when readiness itself passed.
    if (approver?.allowed === true) {
        if (!isQualifyingApproverViewer(approver, viewerLoginLower)) {
            const qualifying = getQualifyingApproverLogins(approver),
                  named      = qualifying.length > 0 ? qualifying.join(', ') : 'none';

            return {
                retry  : false,
                lagKind: null,
                reasons: [{
                    code   : 'VIEWER_NOT_QUALIFYING_APPROVER',
                    message: `Qualifying approval(s) on ${verifiedCommitOid} belong to [${named}], not authenticated seat '${viewerLoginLower}'.`
                }]
            };
        }

        if (approver.review?.commit !== verifiedCommitOid) {
            return {
                retry  : false,
                lagKind: null,
                reasons: [{
                    code   : 'APPROVAL_NOT_ON_HEAD',
                    message: `Qualifying approval names commit '${approver.review?.commit ?? 'none'}', not verified head '${verifiedCommitOid}'.`
                }]
            };
        }
    }

    const expanded = expandReadinessReasons(readiness);

    return {
        retry  : false,
        lagKind: null,
        reasons: expanded.length > 0
            ? expanded
            : [{code: 'NOT_READY', message: 'Live readiness did not certify strict approver merge eligibility.'}]
    };
}

/**
 * @summary Best-effort non-fatal branch deletion after a confirmed squash merge.
 * @param {Object} options
 * @param {String} options.owner
 * @param {String} options.repo
 * @param {String|null} options.baseRefName
 * @param {Object|null} options.branchContext
 * @param {Function} options.rest
 * @returns {Promise<Boolean|'repo-managed'|null>}
 * @private
 */
async function deleteMergedHeadBranch({owner, repo, baseRefName, branchContext, rest}) {
    if (!branchContext) return null;
    if (branchContext.deleteBranchOnMerge === true) return 'repo-managed';

    const {headRefName, isCrossRepository} = branchContext;

    if (!headRefName || isCrossRepository !== false || headRefName === baseRefName) {
        return null;
    }

    const segments = headRefName.split('/');

    if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
        return null;
    }

    const encodedRef = segments.map(encodeURIComponent).join('/');

    try {
        await rest('DELETE', `/repos/${owner}/${repo}/git/refs/heads/${encodedRef}`);
        return true;
    } catch (error) {
        const status = extractHttpStatus(error);
        return status === 404 || status === 422;
    }
}

/**
 * @summary Executes commit-pinned approver auto-merge (post-approval or same-head re-check).
 *
 * Never throws: every refusal, kill-switch hit, staleness check, preparation error, or GitHub REST
 * failure returns a complete structured receipt so a committed approval review is never obscured.
 *
 * @param {Object} options
 * @param {'approval'|'recheck'} [options.mode='approval'] Execution mode (`approval` retries same-head lag up to 4 reads; `recheck` performs 1 read).
 * @param {String} options.owner Repository owner.
 * @param {String} options.repo Repository name.
 * @param {Number} options.prNumber Pull request number.
 * @param {String} options.verifiedCommitOid Exact 40-hex commit SHA approved by the seat.
 * @param {Object|null} [options.viewer=null] Authenticated forge viewer (`{login, ...}`).
 * @param {Object|null} [options.submittedReview=null] Review node committed by `ADD_PULL_REQUEST_REVIEW` (approval mode).
 * @param {Object|null} [options.branchContext=null] `{headRefName, isCrossRepository, deleteBranchOnMerge}` from PR REST read.
 * @param {Function} [options.acquireRest] Optional zero-I/O client acquisition hook returning `{rest, ...}` after local Check 1a passes.
 * @param {Function} [options.prepare] Optional lazy preparation hook executed only after BOTH entry kill-switches pass.
 * @param {Function} [options.readReadiness] Async function returning a live `buildMergeReadinessProjection` payload.
 * @param {Function} [options.rest] Bound GitHub REST client `(method, path, body?)`.
 * @param {Function} [options.isEnabled=defaultIsEnabled] Live per-seat reactive AiConfig kill-switch evaluator.
 * @param {Function} [options.readRemoteSwitch] Optional uncached org-wide repository variable reader seam for tests.
 * @param {Function} [options.waitFn=defaultWaitFn] Async delay seam for bounded lag retries.
 * @returns {Promise<Object>} Canonical approver-merge receipt.
 */
export async function executeApproverMerge({
    mode = 'approval',
    owner,
    repo,
    prNumber,
    verifiedCommitOid,
    viewer = null,
    submittedReview = null,
    branchContext = null,
    acquireRest,
    prepare,
    readReadiness,
    rest,
    isEnabled = defaultIsEnabled,
    readRemoteSwitch,
    waitFn = defaultWaitFn
} = {}) {
    const resolvedMode = mode === 'recheck' ? 'recheck' : 'approval';

    // Kill-Switch Check 1a (entry, per-seat reactive AiConfig leaf): zero API calls if disabled.
    const localAtEntry = await readLocalSwitch(isEnabled, 'entry');

    if (!localAtEntry.open) {
        return buildReceipt({
            mode    : resolvedMode,
            prNumber,
            head    : verifiedCommitOid ?? null,
            attempts: 0,
            reasons : [localAtEntry.reason]
        });
    }

    let resolvedViewer        = viewer,
        resolvedBranchContext = branchContext,
        resolvedReadReadiness = readReadiness,
        resolvedRest          = rest,
        acquiredContext       = null;

    if (!resolvedRest && typeof acquireRest === 'function') {
        try {
            acquiredContext = await acquireRest();
            resolvedRest    = acquiredContext?.rest ?? resolvedRest;
        } catch (error) {
            const code = VIEWER_MISMATCH_ERROR_CODES.has(error?.code)
                ? 'VIEWER_MISMATCH'
                : (error?.code || 'APPROVER_MERGE_PREPARE_FAILED');

            return buildReceipt({
                mode    : resolvedMode,
                prNumber,
                head    : verifiedCommitOid ?? null,
                attempts: 0,
                reasons : [{code, message: error?.message || 'Could not acquire GitHub REST client.'}]
            });
        }
    }

    // Kill-Switch Check 1b (entry, uncached org-wide repo variable): zero readiness reads if off or unreadable.
    const remoteAtEntry = await readLiveRemoteSwitch({rest: resolvedRest, readRemoteSwitch});

    if (!remoteAtEntry.open) {
        return buildReceipt({
            mode    : resolvedMode,
            prNumber,
            head    : verifiedCommitOid ?? null,
            attempts: 0,
            reasons : [remoteAtEntry.reason]
        });
    }

    if (typeof prepare === 'function') {
        try {
            const prepared = await prepare(acquiredContext);

            if (prepared) {
                if (prepared.viewer !== undefined) resolvedViewer = prepared.viewer;
                if (prepared.branchContext !== undefined) resolvedBranchContext = prepared.branchContext;
                if (prepared.readReadiness !== undefined) resolvedReadReadiness = prepared.readReadiness;
                if (prepared.rest !== undefined) resolvedRest = prepared.rest;
            }
        } catch (error) {
            const code = VIEWER_MISMATCH_ERROR_CODES.has(error?.code)
                ? 'VIEWER_MISMATCH'
                : (error?.code || 'APPROVER_MERGE_PREPARE_FAILED');

            return buildReceipt({
                mode    : resolvedMode,
                prNumber,
                head    : verifiedCommitOid ?? null,
                attempts: 0,
                reasons : [{code, message: error?.message || 'Could not prepare approver merge context.'}]
            });
        }
    }

    const viewerLoginLower = typeof resolvedViewer?.login === 'string' && resolvedViewer.login.trim().length > 0
        ? resolvedViewer.login.trim().toLowerCase()
        : '';

    if (!viewerLoginLower) {
        return buildReceipt({
            mode    : resolvedMode,
            prNumber,
            head    : verifiedCommitOid ?? null,
            attempts: 0,
            reasons : [{code: 'VIEWER_MISMATCH', message: 'Authenticated viewer login is missing; refusing approver merge.'}]
        });
    }

    // Bounded readiness read loop: approval retries same-head lag (max 4 reads); recheck runs 1 read.
    const maxAttempts = resolvedMode === 'approval' ? READ_AFTER_WRITE_RETRY_DELAYS_MS.length + 1 : 1;
    let   attempts    = 0,
          readiness   = null,
          lastClass   = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt;

        try {
            readiness = await resolvedReadReadiness();
        } catch (error) {
            return buildReceipt({
                mode   : resolvedMode,
                prNumber,
                head   : verifiedCommitOid ?? null,
                attempts,
                reasons: [{code: error?.code || 'READINESS_READ_FAILED', message: error?.message || 'Live readiness read failed.'}]
            });
        }

        if (passesStrictPostReadGate({readiness, verifiedCommitOid, viewerLoginLower})) {
            lastClass = null;
            break;
        }

        lastClass = classifyNonPassingReadiness({
            mode           : resolvedMode,
            readiness,
            verifiedCommitOid,
            viewerLoginLower,
            submittedReview
        });

        if (!lastClass.retry) {
            if (isReadinessAlreadyMerged(readiness)) {
                const live = await reconcileLivePullRequestMergeState({owner, repo, prNumber, rest: resolvedRest});

                return buildReceipt({
                    mode         : resolvedMode,
                    prNumber,
                    readiness,
                    attempted    : false,
                    merged       : true,
                    alreadyMerged: true,
                    mergedBy     : live?.mergedBy ?? null,
                    sha          : live?.sha ?? null,
                    head         : live?.headSha ?? readiness?.head ?? verifiedCommitOid ?? null,
                    branchDeleted: null,
                    attempts,
                    reasons      : []
                });
            }

            return buildReceipt({
                mode   : resolvedMode,
                prNumber,
                readiness,
                head   : readiness?.head ?? verifiedCommitOid ?? null,
                attempts,
                reasons: lastClass.reasons
            });
        }

        if (attempt < maxAttempts) {
            try {
                await waitFn(READ_AFTER_WRITE_RETRY_DELAYS_MS[attempt - 1]);
            } catch (error) {
                return buildReceipt({
                    mode   : resolvedMode,
                    prNumber,
                    readiness,
                    head   : readiness?.head ?? verifiedCommitOid ?? null,
                    attempts,
                    reasons: [{code: 'READINESS_RETRY_WAIT_FAILED', message: error?.message || 'Retry wait failed.'}]
                });
            }
        }
    }

    if (lastClass) {
        const exhaustedReasons = lastClass.lagKind === 'source-changed'
            ? lastClass.reasons
            : [{
                code   : 'APPROVAL_NOT_OBSERVED',
                message: `Approval by @${resolvedViewer.login} on ${verifiedCommitOid} was not observed in live readiness after ${attempts} read(s).`
            }, ...lastClass.reasons];

        return buildReceipt({
            mode   : resolvedMode,
            prNumber,
            readiness,
            head   : readiness?.head ?? verifiedCommitOid ?? null,
            attempts,
            reasons: exhaustedReasons
        });
    }

    // Kill-Switch Check 2a (pre-PUT, per-seat reactive AiConfig leaf).
    const localBeforeMerge = await readLocalSwitch(isEnabled, 'pre-merge');

    if (!localBeforeMerge.open) {
        return buildReceipt({
            mode   : resolvedMode,
            prNumber,
            readiness,
            head   : readiness.head,
            attempts,
            reasons: [localBeforeMerge.reason]
        });
    }

    // Kill-Switch Check 2b (pre-PUT, uncached org-wide repo variable).
    const remoteBeforeMerge = await readLiveRemoteSwitch({rest: resolvedRest, readRemoteSwitch});

    if (!remoteBeforeMerge.open) {
        return buildReceipt({
            mode   : resolvedMode,
            prNumber,
            readiness,
            head   : readiness.head,
            attempts,
            reasons: [remoteBeforeMerge.reason]
        });
    }

    // Commit-pinned REST squash merge — sent exactly once (`retry: false`) so a lost 502/network
    // answer never fires a second delayed merge after switch/stop checks or turns a succeeded merge
    // into a false HTTP 405 refusal. Anything short of a clear `{merged: true, sha}` reads the live
    // PR once to report the real outcome truthfully.
    let mergeResponse = null,
        mergeError    = null;

    try {
        mergeResponse = await resolvedRest('PUT', `/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
            sha         : readiness.approverMerge.head,
            merge_method: 'squash'
        }, {retry: false});
    } catch (error) {
        mergeError = error;
    }

    const clearMergeSuccess = !mergeError &&
        mergeResponse?.merged === true &&
        typeof mergeResponse?.sha === 'string' &&
        mergeResponse.sha.length > 0;

    if (!clearMergeSuccess) {
        const live = await reconcileLivePullRequestMergeState({owner, repo, prNumber, rest: resolvedRest});

        if (live?.merged === true) {
            const mergedByOther = Boolean(live.mergedBy && live.mergedBy.toLowerCase() !== viewerLoginLower),
                  branchDeleted = mergedByOther
                      ? null
                      : await deleteMergedHeadBranch({
                          owner,
                          repo,
                          baseRefName  : readiness.base ?? null,
                          branchContext: resolvedBranchContext,
                          rest         : resolvedRest
                      });

            return buildReceipt({
                mode         : resolvedMode,
                prNumber,
                readiness,
                attempted    : true,
                merged       : true,
                alreadyMerged: mergedByOther,
                mergedBy     : live.mergedBy,
                sha          : live.sha,
                head         : live.headSha ?? readiness.head,
                branchDeleted,
                attempts,
                reasons      : []
            });
        }

        const failureReason = mergeError
            ? mapMergeErrorReason(mergeError)
            : {
                code   : 'MERGE_RESPONSE_UNVERIFIABLE',
                message: 'GitHub PUT /merge did not return both `merged: true` and a non-empty merge commit `sha`.'
            };

        return buildReceipt({
            mode     : resolvedMode,
            prNumber,
            readiness,
            attempted: true,
            merged   : false,
            sha      : null,
            head     : readiness.head,
            attempts,
            reasons  : [failureReason]
        });
    }

    const branchDeleted = await deleteMergedHeadBranch({
        owner,
        repo,
        baseRefName  : readiness.base ?? null,
        branchContext: resolvedBranchContext,
        rest         : resolvedRest
    });

    return buildReceipt({
        mode     : resolvedMode,
        prNumber,
        readiness,
        attempted: true,
        merged   : true,
        sha      : mergeResponse.sha,
        head     : readiness.head,
        branchDeleted,
        attempts,
        reasons  : []
    });
}

export default executeApproverMerge;
