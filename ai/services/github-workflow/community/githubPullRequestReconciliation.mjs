import {GENESIS_BASIS}             from './githubIssueReconciliation.mjs';
import {pullRequestToObservations} from './githubPullRequestObservations.mjs';
import {bindCommunityCoverage}     from '../../memory-core/communityCoverageContract.mjs';
import {
    assertLastEditedAtMatch, assertRequiredSeams, errorMessage, stripCreatedEdit
} from './reconciliationPrimitives.mjs';

const REQUIRED_SEAMS = [
    'fetchPullRequestsPage', 'exhaustConversation', 'fetchTimelinePage',
    'fetchReviewCommentSnapshot', 'fetchContentEditHeads', 'fetchContentEditsPage',
    'verifyContentEntities', 'fetchCensusPage'
];

/**
 * @summary Exhausts an inline-headed GraphQL connection with unique-id, cursor-progress, and
 * total-count verification. Shared by PR timeline and `userContentEdits` axes.
 * @param {Object} options
 * @returns {Promise<{items: Object[], truncated: Boolean}>}
 */
async function exhaustInlineConnection({
    initialNodes, initialPageInfo, expectedTotal, maxPages,
    validateNode, errorPrefix, errorSuffix = '', duplicatePrefix, fetchNextPage
}) {
    const items  = [],
          ids    = new Set(),
          append = nodes => {
              for (const node of nodes) {
                  validateNode(node);
                  if (ids.has(node.id)) {
                      throw new Error(`${duplicatePrefix}:${node.id}`)
                  }
                  ids.add(node.id);
                  items.push(node)
              }
          };

    append(initialNodes);

    let pageInfo = initialPageInfo,
        pages    = 1;

    while (pageInfo?.hasNextPage) {
        if (pages >= maxPages) {
            return {items, truncated: true}
        }
        if (!pageInfo.endCursor) {
            throw new Error(`${errorPrefix}_CURSOR_MISSING${errorSuffix}`)
        }

        const previous = pageInfo.endCursor,
              next     = await fetchNextPage(previous);

        append(next.nodes);
        pageInfo = next.pageInfo;
        pages++;

        if (pageInfo?.hasNextPage && (!pageInfo.endCursor || pageInfo.endCursor === previous)) {
            throw new Error(`${errorPrefix}_CURSOR_STALLED${errorSuffix}`)
        }
    }

    if (items.length !== expectedTotal) {
        throw new Error(`${errorPrefix}_COUNT_MISMATCH${errorSuffix}`)
    }

    return {items, truncated: false}
}

/**
 * @summary Drives one PR timeline connection to exhaustion while pinning every continuation page
 * to both the root revision and GitHub's connection-owned mutation token. `filteredCount` proves
 * the selected event-family total; missing connection evidence is never interpreted as empty.
 * @param {Object} options
 * @returns {Promise<{items: Object[], truncated: Boolean}>}
 */
async function exhaustTimeline({pullRequest, fetchTimelinePage, maxPages}) {
    const validateConnection = connection => {
        if (!connection || !Array.isArray(connection.nodes) || !connection.pageInfo ||
            !Number.isFinite(connection.filteredCount) || typeof connection.updatedAt !== 'string') {
            throw new Error('PULL_REQUEST_RECONCILIATION_TIMELINE_PAGE_INVALID')
        }
    };

    validateConnection(pullRequest.timeline);

    const expectedTotal      = pullRequest.timeline.filteredCount,
          connectionRevision = pullRequest.timeline.updatedAt;

    return exhaustInlineConnection({
        initialNodes   : pullRequest.timeline.nodes,
        initialPageInfo: pullRequest.timeline.pageInfo,
        expectedTotal,
        maxPages,
        errorPrefix    : 'PULL_REQUEST_RECONCILIATION_TIMELINE',
        duplicatePrefix: 'PULL_REQUEST_RECONCILIATION_DUPLICATE_TIMELINE_ID',
        validateNode   : node => {
            if (!node?.id) throw new Error('PULL_REQUEST_RECONCILIATION_TIMELINE_EVENT_MISSING_ID')
        },
        fetchNextPage: async cursor => {
            const page = await fetchTimelinePage({pullRequestId: pullRequest.id, cursor});

            if (page.rootUpdatedAt !== pullRequest.updatedAt) {
                throw new Error('PULL_REQUEST_RECONCILIATION_TIMELINE_MUTATED')
            }

            const connection = {
                nodes        : page.events,
                pageInfo     : page.pageInfo,
                filteredCount: page.filteredCount,
                updatedAt    : page.connectionUpdatedAt
            };

            validateConnection(connection);

            if (connection.updatedAt !== connectionRevision || connection.filteredCount !== expectedTotal) {
                throw new Error('PULL_REQUEST_RECONCILIATION_TIMELINE_MUTATED')
            }

            return connection
        }
    })
}

/**
 * @summary Exhausts one `userContentEdits` connection by stable node id. GitHub may include the
 * creation revision in this connection; `includesCreatedEdit` makes that provider fact explicit so
 * it can be removed without collapsing any actual edit occurrence.
 * @param {Object} options
 * @returns {Promise<{entity: Object, truncated: Boolean}>}
 */
async function exhaustContentEdits({entity, fetchContentEditsPage, maxPages}) {
    const entityNodeId = entity?.nodeId ?? entity?.id;

    if (!entityNodeId || !entity?.id) {
        throw new Error('PULL_REQUEST_RECONCILIATION_EDIT_ENTITY_MISSING_ID')
    }

    const validatePage = page => {
        if (!page || page.id !== entityNodeId || page.createdAt !== entity.createdAt ||
            page.updatedAt !== entity.updatedAt || typeof page.includesCreatedEdit !== 'boolean' ||
            !page.userContentEdits || !Array.isArray(page.userContentEdits.nodes) ||
            !page.userContentEdits.pageInfo || !Number.isFinite(page.userContentEdits.totalCount)) {
            throw new Error(`PULL_REQUEST_RECONCILIATION_EDIT_PAGE_INVALID:${entity.id}`)
        }
    };

    const initialPage = {
        id                 : entityNodeId,
        createdAt          : entity.createdAt,
        updatedAt          : entity.updatedAt,
        includesCreatedEdit: entity.includesCreatedEdit,
        userContentEdits   : entity.userContentEdits
    };

    validatePage(initialPage);

    const expectedTotal       = initialPage.userContentEdits.totalCount,
          includesCreatedEdit = initialPage.includesCreatedEdit,
          exhausted           = await exhaustInlineConnection({
              initialNodes   : initialPage.userContentEdits.nodes,
              initialPageInfo: initialPage.userContentEdits.pageInfo,
              expectedTotal,
              maxPages,
              errorPrefix    : 'PULL_REQUEST_RECONCILIATION_EDIT',
              errorSuffix    : `:${entity.id}`,
              duplicatePrefix: 'PULL_REQUEST_RECONCILIATION_DUPLICATE_EDIT_ID',
              validateNode   : edit => {
                  if (!edit?.id || !edit.editedAt) throw new Error(`PULL_REQUEST_RECONCILIATION_EDIT_MISSING_ID:${entity.id}`)
              },
              fetchNextPage: async cursor => {
                  const page = await fetchContentEditsPage({entityNodeId, cursor});

                  validatePage(page);

                  if (page.includesCreatedEdit !== includesCreatedEdit || page.userContentEdits.totalCount !== expectedTotal) {
                      throw new Error(`PULL_REQUEST_RECONCILIATION_EDIT_CONNECTION_MUTATED:${entity.id}`)
                  }

                  return page.userContentEdits
              }
          });

    if (exhausted.truncated) {
        return {entity: {...entity, contentEdits: []}, truncated: true}
    }

    const contentEdits = stripCreatedEdit(
        exhausted.items,
        entity.createdAt,
        includesCreatedEdit,
        `PULL_REQUEST_RECONCILIATION_CREATED_EDIT_AMBIGUOUS:${entity.id}`
    );

    assertLastEditedAtMatch(entity, contentEdits, `PULL_REQUEST_RECONCILIATION_LAST_EDIT_MISMATCH:${entity.id}`);

    return {entity: {...entity, contentEdits}, truncated: false}
}

/**
 * @summary Returns the four response-bearing content groups in deterministic provider order.
 * @param {Object} source
 * @returns {Array} Ordered `[groupName, entities]` pairs.
 */
function contentEntityGroups(source) {
    return [
        ['pullRequest', [source.pullRequest]],
        ['comments', source.comments],
        ['reviews', source.reviews],
        ['reviewComments', source.reviewComments]
    ]
}

/**
 * @summary Exhausts revision connections for the root and all three response-bearing child
 * families. Processing stays deterministic in provider order; any entity cap makes the whole PR
 * inadmissible so a partial revision history cannot masquerade as a complete snapshot.
 * @param {Object} options
 * @returns {Promise<Object>}
 */
async function exhaustContentEditFamilies({
    pullRequest, comments, reviews, reviewComments, fetchContentEditsPage, maxPages
}) {
    const result             = {},
          truncatedEntityIds = [];

    for (const [name, entities] of contentEntityGroups({pullRequest, comments, reviews, reviewComments})) {
        result[name] = [];

        for (const entity of entities) {
            const exhausted = await exhaustContentEdits({entity, fetchContentEditsPage, maxPages});

            result[name].push(exhausted.entity);
            if (exhausted.truncated) truncatedEntityIds.push(entity.id)
        }
    }

    result.pullRequest        = result.pullRequest[0];
    result.truncatedEntityIds = truncatedEntityIds;

    return result
}

/**
 * @summary Adds at most one gap per candidate/axis and makes the candidate inadmissible. The
 * provider root remains in currentInventory even when one child family cannot be proven.
 * @param {Object} candidate
 * @param {Object[]} gaps
 * @param {String} axis
 * @param {*} reason
 * @param {Object} [details]
 * @returns {void}
 */
function markCandidateGap(candidate, gaps, axis, reason, details = {}) {
    candidate.failedAxes ??= new Set();

    if (!candidate.failedAxes.has(axis)) {
        gaps.push({axis, pullRequestId: candidate.pullRequest.id, ...details, reason: errorMessage(reason)});
        candidate.failedAxes.add(axis)
    }

    candidate.invalid = true
}

/**
 * @summary Runs one repository-wide batched entity seam call across candidates and routes
 * batch-level or per-entry failures to the owning candidate's gap axis without rejecting siblings.
 * @param {Object} options
 * @returns {Promise<Boolean>} True when the seam returned an aligned outcome array.
 */
async function runCandidateEntityBatch({
    candidates, getSource, onCandidate, mapInput, fetchBatch, gaps, axis,
    invalidBatchError, acceptOutcome, getEntityId
}) {
    const references = [];

    for (const candidate of candidates) {
        onCandidate?.(candidate);

        for (const [group, entities] of contentEntityGroups(getSource(candidate))) {
            entities.forEach((entity, index) => references.push({candidate, entity, group, index}))
        }
    }

    const entities = references.map(mapInput);
    let   outcomes;

    try {
        outcomes = await fetchBatch({entities})
    } catch (error) {
        candidates.forEach(candidate => markCandidateGap(candidate, gaps, axis, error));
        return false
    }

    if (!Array.isArray(outcomes) || outcomes.length !== references.length) {
        candidates.forEach(candidate => markCandidateGap(candidate, gaps, axis, invalidBatchError));
        return false
    }

    outcomes.forEach((outcome, index) => {
        const reference = references[index];

        if (outcome?.status !== 'fulfilled' || !acceptOutcome(outcome.value, reference, entities[index])) {
            markCandidateGap(
                reference.candidate, gaps, axis,
                outcome?.status === 'rejected'
                    ? outcome.reason
                    : `PULL_REQUEST_RECONCILIATION_CONTENT_MUTATED:${getEntityId(reference, entities[index])}`
            )
        }
    });

    return true
}

/**
 * @summary Hydrates edit-connection heads for every candidate in one repository-wide seam call.
 * @param {Object} options
 * @returns {Promise<void>}
 */
async function hydrateContentEntityHeads({candidates, fetchContentEditHeads, gaps}) {
    const aligned = await runCandidateEntityBatch({
        candidates,
        getSource  : candidate => candidate,
        onCandidate: candidate => {
            candidate.hydrated = {
                pullRequest   : new Array(1),
                comments      : new Array(candidate.comments.length),
                reviews       : new Array(candidate.reviews.length),
                reviewComments: new Array(candidate.reviewComments.length)
            }
        },
        mapInput         : reference => reference.entity,
        fetchBatch       : fetchContentEditHeads,
        gaps,
        axis             : 'content-edits',
        invalidBatchError: 'PULL_REQUEST_RECONCILIATION_CONTENT_EDIT_HEADS_INVALID',
        getEntityId      : ({entity}) => entity.id,
        acceptOutcome    : (hydrated, {candidate, entity, group, index}) => {
            const expectedNodeId = entity.nodeId ?? entity.id,
                  actualNodeId   = hydrated?.nodeId ?? hydrated?.id;

            if (!hydrated || actualNodeId !== expectedNodeId || hydrated.id !== entity.id ||
                hydrated.createdAt !== entity.createdAt || hydrated.updatedAt !== entity.updatedAt) {
                return false
            }

            candidate.hydrated[group][index] = hydrated;
            return true
        }
    });

    if (aligned) {
        candidates.forEach(candidate => { candidate.hydrated.pullRequest = candidate.hydrated.pullRequest[0] })
    }
}

/**
 * @summary Verifies every reconciled content entity in one repository-wide seam call.
 * @param {Object} options
 * @returns {Promise<void>}
 */
async function verifyCandidateContentEntities({candidates, verifyContentEntities, gaps}) {
    await runCandidateEntityBatch({
        candidates,
        getSource        : candidate => candidate.reconciled,
        mapInput         : ({entity}) => ({id: entity.nodeId ?? entity.id, updatedAt: entity.updatedAt}),
        fetchBatch       : verifyContentEntities,
        gaps,
        axis             : 'pull-request-snapshot',
        invalidBatchError: 'PULL_REQUEST_RECONCILIATION_CONTENT_VERIFICATION_INVALID',
        getEntityId      : (_, revision) => revision.id,
        acceptOutcome    : (verified, _, revision) => verified?.id === revision.id && verified?.updatedAt === revision.updatedAt
    })
}

/**
 * @summary Walks a paginated PR root connection with total-count, unique-id, and cursor-progress
 * verification. Shared between the evidence-bearing root pass and the second-pass census check.
 * @param {Object} options
 * @returns {Promise<{items: Object[], cursor: String|null, truncated: Boolean}>}
 */
async function enumeratePullRequestPages({
    fetchPage, maxPages = Infinity, errorPrefix, onPageCap, onTotalMutated, onCountMismatch, mapNode
}) {
    const items = [],
          ids   = new Set();

    let cursor        = null,
        expectedTotal = null,
        pageCount     = 0,
        truncated     = false;

    for (;;) {
        if (pageCount >= maxPages) {
            truncated = true;
            onPageCap?.(cursor);
            break
        }

        const page = await fetchPage({cursor});

        if (!Array.isArray(page.pullRequests) || !page.pageInfo || !Number.isFinite(page.totalCount)) {
            throw new Error(`${errorPrefix}_PAGE_INVALID`)
        }

        pageCount++;

        if (expectedTotal === null) {
            expectedTotal = page.totalCount
        } else if (expectedTotal !== page.totalCount) {
            onTotalMutated(page.totalCount);
            expectedTotal = page.totalCount
        }

        for (const pullRequest of page.pullRequests) {
            const mapped = mapNode(pullRequest, ids);

            ids.add(pullRequest.id);
            items.push(mapped)
        }

        const previous = cursor;
        cursor = page.pageInfo.endCursor ?? cursor;

        if (!page.pageInfo.hasNextPage) {
            break
        }
        if (!cursor || cursor === previous) {
            throw new Error(`${errorPrefix}_CURSOR_STALLED`)
        }
    }

    if (!truncated && expectedTotal !== items.length) {
        onCountMismatch(expectedTotal, items.length)
    }

    return {items, cursor, truncated}
}

/**
 * @summary Exhaustively reconciles PR roots plus four independent child axes: issue comments,
 * reviews, inline review comments, their independent revision connections, and provider timeline
 * events. GraphQL comment/review exhaustion and REST two-pass verification are injected from the
 * existing PullRequestHistoryService gold standard; the runner adds all-state root re-enumeration,
 * revision-token verification, root-census verification and metadata-only normalization. Actual
 * acquisition gaps remain distinct from fixed provider limitations in the persisted coverage contract.
 * @param {Object} seams
 * @param {Function} seams.fetchPullRequestsPage
 * @param {Function} seams.exhaustConversation
 * @param {Function} seams.fetchTimelinePage
 * @param {Function} seams.fetchReviewCommentSnapshot
 * @param {Function} seams.fetchContentEditHeads
 * @param {Function} seams.fetchContentEditsPage
 * @param {Function} seams.verifyContentEntities
 * @param {Function} seams.fetchCensusPage
 * @param {Object} [options]
 * @param {Number} [options.maxRootPages=Infinity]
 * @param {Number} [options.maxTimelinePagesPerPullRequest=Infinity]
 * @param {Number} [options.maxEditPagesPerEntity=Infinity]
 * @returns {Promise<{observations: Object[], coverage: Object, nextProviderState: Object, currentInventory: String[]}>}
 */
export async function reconcilePullRequestActivity(seams, options = {}) {
    assertRequiredSeams(seams, REQUIRED_SEAMS, 'PULL_REQUEST_RECONCILIATION_REQUIRES_FETCH_SEAMS');

    const {
        fetchPullRequestsPage, exhaustConversation, fetchTimelinePage,
        fetchReviewCommentSnapshot, fetchContentEditHeads, fetchContentEditsPage,
        verifyContentEntities, fetchCensusPage
    } = seams;

    const {
        maxRootPages                   = Infinity,
        maxTimelinePagesPerPullRequest = Infinity,
        maxEditPagesPerEntity          = Infinity
    } = options;

    // Only actual acquisition failures belong here; the bound contract carries fixed limitations.
    const gaps      = [],
          pushPrGap = (axis, pullRequestId, reason) => gaps.push({axis, pullRequestId, reason: errorMessage(reason)});

    const rootResult = await enumeratePullRequestPages({
              fetchPage      : fetchPullRequestsPage,
              maxPages       : maxRootPages,
              errorPrefix    : 'PULL_REQUEST_RECONCILIATION_ROOT',
              onPageCap      : afterCursor => gaps.push({axis: 'pull-requests', afterCursor, reason: 'page-cap'}),
              onTotalMutated : () => gaps.push({axis: 'pull-request-census', reason: 'total-count-mutated'}),
              onCountMismatch: (expected, fetched) => gaps.push({
            axis: 'pull-request-census', reason: 'root-count-mismatch', expected, fetched
        }),
              mapNode        : (pullRequest, ids) => {
                  if (!pullRequest?.id) throw new Error('PULL_REQUEST_RECONCILIATION_ROOT_MISSING_ID');
                  if (ids.has(pullRequest.id)) throw new Error(`PULL_REQUEST_RECONCILIATION_DUPLICATE_ROOT_ID:${pullRequest.id}`);
                  return pullRequest
              }
          }),
          pullRequests = rootResult.items,
          candidates   = [],
          observations = [];

    let reviewCommentSnapshot,
        reviewCommentSnapshotError;

    try {
        reviewCommentSnapshot = await fetchReviewCommentSnapshot();

        if (!(reviewCommentSnapshot?.reviewCommentsByPullRequestNumber instanceof Map) ||
            !(reviewCommentSnapshot?.failuresByPullRequestNumber instanceof Map)) {
            throw new Error('PULL_REQUEST_RECONCILIATION_REVIEW_COMMENT_SNAPSHOT_INVALID')
        }
    } catch (error) {
        reviewCommentSnapshotError = error;
        gaps.push({axis: 'inline-review-comments', reason: errorMessage(error)})
    }

    for (const pullRequest of pullRequests) {
        if (reviewCommentSnapshotError) continue;

        const reviewCommentFailure = reviewCommentSnapshot.failuresByPullRequestNumber.get(pullRequest.number);

        if (reviewCommentFailure) {
            pushPrGap('inline-review-comments', pullRequest.id, reviewCommentFailure);
            continue
        }

        const reviewComments = reviewCommentSnapshot.reviewCommentsByPullRequestNumber.get(pullRequest.number) ?? [];

        if (!Array.isArray(reviewComments)) {
            pushPrGap('inline-review-comments', pullRequest.id, 'PULL_REQUEST_RECONCILIATION_REVIEW_COMMENT_GROUP_INVALID');
            continue
        }

        const [conversationResult, timelineResult] = await Promise.allSettled([
            exhaustConversation({pullRequest}),
            exhaustTimeline({pullRequest, fetchTimelinePage, maxPages: maxTimelinePagesPerPullRequest})
        ]);

        const failedAxes = [['comments-reviews', conversationResult], ['timeline', timelineResult]]
            .filter(([, result]) => result.status === 'rejected');

        if (failedAxes.length) {
            failedAxes.forEach(([axis, result]) => pushPrGap(axis, pullRequest.id, result.reason));
            continue
        }

        if (timelineResult.value.truncated) {
            pushPrGap('timeline', pullRequest.id, 'page-cap');
            // A partial timeline can omit a dismissal that supplies a review's immutable original
            // disposition. Admit no facts from that mixed PR snapshot; the live root still remains
            // in currentInventory so incompleteness cannot masquerade as deletion.
            continue
        }

        if (!Array.isArray(conversationResult.value?.comments) || !Array.isArray(conversationResult.value?.reviews)) {
            pushPrGap('comments-reviews', pullRequest.id, 'PULL_REQUEST_RECONCILIATION_CONVERSATION_INVALID');
            continue
        }

        candidates.push({
            pullRequest,
            comments: conversationResult.value.comments,
            reviews : conversationResult.value.reviews,
            reviewComments,
            timeline: timelineResult.value.items,
            invalid : false
        })
    }

    if (candidates.length) {
        await hydrateContentEntityHeads({candidates, fetchContentEditHeads, gaps})
    }

    for (const candidate of candidates) {
        if (candidate.invalid) continue;

        try {
            candidate.reconciled = await exhaustContentEditFamilies({
                ...candidate.hydrated, fetchContentEditsPage, maxPages: maxEditPagesPerEntity
            })
        } catch (error) {
            markCandidateGap(candidate, gaps, 'content-edits', error);
            continue
        }

        if (candidate.reconciled.truncatedEntityIds.length) {
            markCandidateGap(candidate, gaps, 'content-edits', 'page-cap', {
                providerEntityId: candidate.reconciled.truncatedEntityIds[0]
            })
        }
    }

    const verificationCandidates = candidates.filter(candidate => !candidate.invalid && candidate.reconciled);

    if (verificationCandidates.length) {
        await verifyCandidateContentEntities({candidates: verificationCandidates, verifyContentEntities, gaps})
    }

    if (!rootResult.truncated) {
        try {
            const {items: verified} = await enumeratePullRequestPages({
                      fetchPage      : fetchCensusPage,
                      errorPrefix    : 'PULL_REQUEST_RECONCILIATION_VERIFICATION',
                      onTotalMutated : () => { throw new Error('PULL_REQUEST_RECONCILIATION_VERIFICATION_TOTAL_MUTATED') },
                      onCountMismatch: () => { throw new Error('PULL_REQUEST_RECONCILIATION_VERIFICATION_COUNT_MISMATCH') },
                      mapNode        : (pullRequest, ids) => {
                          if (!pullRequest?.id || typeof pullRequest.updatedAt !== 'string' ||
                              !pullRequest.timeline || !Number.isFinite(pullRequest.timeline.filteredCount) ||
                              typeof pullRequest.timeline.updatedAt !== 'string' || ids.has(pullRequest.id)) {
                              throw new Error('PULL_REQUEST_RECONCILIATION_VERIFICATION_ID_INVALID')
                          }
                          return {
                              id       : pullRequest.id,
                              updatedAt: pullRequest.updatedAt,
                              timeline : {
                                  filteredCount: pullRequest.timeline.filteredCount,
                                  updatedAt    : pullRequest.timeline.updatedAt
                              }
                          }
                      }
                  }),
                  initialIds  = pullRequests.map(pullRequest => pullRequest.id),
                  verifiedIds = verified.map(pullRequest => pullRequest.id);

            if (JSON.stringify(initialIds) !== JSON.stringify(verifiedIds)) {
                gaps.push({axis: 'pull-request-census-verification', reason: 'root-membership-mutated'});
                candidates.forEach(candidate => { candidate.invalid = true })
            } else {
                const candidatesById = new Map(candidates.map(candidate => [candidate.pullRequest.id, candidate]));

                pullRequests.forEach((pullRequest, index) => {
                    const candidate = candidatesById.get(pullRequest.id),
                          revision  = verified[index];

                    if (!candidate || candidate.invalid) return;

                    if (revision.updatedAt !== pullRequest.updatedAt) {
                        markCandidateGap(
                            candidate, gaps, 'pull-request-census-verification',
                            `PULL_REQUEST_RECONCILIATION_ROOT_MUTATED:${pullRequest.id}`
                        )
                    } else if (revision.timeline.filteredCount !== pullRequest.timeline.filteredCount ||
                        revision.timeline.updatedAt !== pullRequest.timeline.updatedAt) {
                        markCandidateGap(
                            candidate, gaps, 'pull-request-census-verification',
                            `PULL_REQUEST_RECONCILIATION_TIMELINE_MUTATED:${pullRequest.id}`
                        )
                    }
                })
            }
        } catch (error) {
            gaps.push({axis: 'pull-request-census-verification', reason: errorMessage(error)});
            candidates.forEach(candidate => { candidate.invalid = true })
        }
    }

    for (const candidate of candidates) {
        if (candidate.invalid || !candidate.reconciled) continue;

        try {
            observations.push(...pullRequestToObservations({
                ...candidate.reconciled.pullRequest,
                comments      : candidate.reconciled.comments,
                reviews       : candidate.reconciled.reviews,
                reviewComments: candidate.reconciled.reviewComments,
                timeline      : candidate.timeline
            }))
        } catch (error) {
            markCandidateGap(candidate, gaps, 'normalization', error)
        }
    }

    return {
        observations,
        coverage: bindCommunityCoverage('pulls', {
            fromBasis: GENESIS_BASIS,
            toBasis  : rootResult.cursor ?? GENESIS_BASIS,
            complete : gaps.length === 0,
            ...(gaps.length ? {gaps} : {})
        }),
        nextProviderState: {pullRequestsCursor: rootResult.cursor, rootCount: pullRequests.length},
        currentInventory : pullRequests.map(pullRequest => pullRequest.id)
    }
}
