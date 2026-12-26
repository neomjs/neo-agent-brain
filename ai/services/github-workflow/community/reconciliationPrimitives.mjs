import {assembleIssueBatch} from './assembleIssueBatch.mjs';
import {classifyAbsences}   from './githubIssueAbsence.mjs';

/**
 * @summary Maximum GraphQL node ids requested per `nodes(ids: $ids)` verification batch.
 * @member {Number}
 */
export const GRAPHQL_NODE_BATCH_SIZE = 100;

/**
 * @summary Shared metadata-only GraphQL selection for provider actor identity and kind.
 * @member {String}
 */
export const ACTOR_SELECTION = 'login __typename';

/**
 * @summary Shared GraphQL pagination selection for cursor-exhausted connections.
 * @member {String}
 */
export const PAGE_INFO_SELECTION = 'pageInfo { hasNextPage endCursor }';

/**
 * @summary Shared GraphQL connection selection for metadata-only `userContentEdits` pagination.
 * @member {String}
 */
export const USER_CONTENT_EDIT_CONNECTION_SELECTION = `
      totalCount
      ${PAGE_INFO_SELECTION}
      nodes {
        id editedAt
        editor { ${ACTOR_SELECTION} }
      }`;

/**
 * @summary Canonical fail-closed actor projection when provider evidence omits an actor.
 * @member {Readonly<{actorId: null, actorKind: String, sourceAssociation: null}>}
 */
export const UNATTRIBUTED_ACTOR = Object.freeze({
    actorId          : null,
    actorKind        : 'unknown',
    sourceAssociation: null
});

/**
 * @summary Normalizes a thrown value into a string without losing non-Error seam failures.
 * @param {*} error
 * @returns {String}
 */
export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error)
}

/**
 * @summary Asserts that every required acquisition or verification seam function is present.
 * @param {Object|null|undefined} seams
 * @param {String[]} requiredKeys
 * @param {String} errorCode
 * @returns {void}
 */
export function assertRequiredSeams(seams, requiredKeys, errorCode) {
    if (requiredKeys.some(key => typeof seams?.[key] !== 'function')) {
        throw new Error(errorCode)
    }
}

/**
 * @summary Asserts that every configured page cap is either unbounded (`Infinity`) or a non-negative integer.
 * @param {Number[]} caps
 * @param {String} errorCode
 * @returns {void}
 */
export function assertNonNegativePageCaps(caps, errorCode) {
    for (const cap of caps) {
        if (cap !== Infinity && (!Number.isInteger(cap) || cap < 0)) {
            throw new Error(errorCode)
        }
    }
}

/**
 * @summary Maps a GitHub GraphQL actor `__typename` onto the provider actor-kind axis.
 * Absent or unrecognized typenames fail closed to `'unknown'` and are never guessed from a login.
 * @param {String|null} [typename] The GraphQL `__typename` of the actor node.
 * @returns {String} One of user | bot | organization | mannequin | enterprise-user | unknown.
 */
export function actorKindFromTypename(typename) {
    switch (typename) {
        case 'User':                  return 'user';
        case 'Bot':                   return 'bot';
        case 'Organization':          return 'organization';
        case 'Mannequin':             return 'mannequin';
        case 'EnterpriseUserAccount': return 'enterprise-user';
        default:                      return 'unknown'
    }
}

/**
 * @summary Projects an actor node onto `{actorId, actorKind, sourceAssociation}` while keeping
 * provider identity kind orthogonal to source-relative association.
 * @param {Object|null} [actor] `{login, __typename}` — may be null for a deleted/ghost author.
 * @param {String|null} [sourceAssociation=null] Provider association-with-source, or null when absent.
 * @returns {{actorId: String|null, actorKind: String, sourceAssociation: String|null}}
 */
export function projectActor(actor, sourceAssociation = null) {
    return {
        actorId  : actor?.login ?? null,
        actorKind: actorKindFromTypename(actor?.__typename),
        sourceAssociation
    }
}

/**
 * @summary Projects an edit actor only when GitHub supplied an editor node; missing editor
 * evidence stays explicitly unattributed and never reuses the original author.
 * @param {Object|null} [editor]
 * @returns {{actorId: String|null, actorKind: String, sourceAssociation: String|null}}
 */
export function projectEditor(editor) {
    return editor ? projectActor(editor) : {...UNATTRIBUTED_ACTOR}
}

/**
 * @summary Returns the explicitly unattributed actor projection for an edit carrying `lastEditedAt`
 * without provider editor identity.
 * @returns {{actorId: null, actorKind: String, sourceAssociation: null, lossMarker: String}}
 */
export function unattributedEdit() {
    return {...UNATTRIBUTED_ACTOR, lossMarker: 'editor-unattributed'}
}

/**
 * @summary Removes the single provider-marked creation revision from an exhausted `userContentEdits`
 * list, failing closed when `createdAt` matches zero or multiple revisions.
 * @param {Object[]} edits
 * @param {String} createdAt
 * @param {Boolean} includesCreatedEdit
 * @param {String} ambiguousError
 * @returns {Object[]}
 */
export function stripCreatedEdit(edits, createdAt, includesCreatedEdit, ambiguousError) {
    if (!includesCreatedEdit) {
        return edits
    }

    const creationEdits = edits.filter(edit => edit.editedAt === createdAt);

    if (creationEdits.length !== 1) {
        throw new Error(ambiguousError)
    }

    return edits.filter(edit => edit !== creationEdits[0])
}

/**
 * @summary Verifies that an entity carrying its own `lastEditedAt` property matches the newest
 * exhausted edit revision timestamp.
 * @param {Object} entity
 * @param {Object[]} contentEdits
 * @param {String} mismatchError
 * @returns {void}
 */
export function assertLastEditedAtMatch(entity, contentEdits, mismatchError) {
    if (!Object.hasOwn(entity, 'lastEditedAt')) {
        return
    }

    const latestEdit = contentEdits.reduce(
        (latest, edit) => !latest || edit.editedAt > latest ? edit.editedAt : latest,
        null
    );

    if ((entity.lastEditedAt ?? null) !== latestEdit) {
        throw new Error(mismatchError)
    }
}

/**
 * @summary Appends metadata-only user-content edit observations for one entity using stable
 * `UserContentEdit.id` coordinates and editor-only attribution.
 * @param {Object[]} observations
 * @param {Object} entity
 * @param {Object} options
 * @param {String} options.occurrenceKind
 * @param {String} options.revisionOf
 * @param {String|null} [options.parentProviderEntityId=null]
 * @param {String} options.errorPrefix
 * @param {Boolean} [options.verifyLastEditedAt=false]
 * @returns {void}
 */
export function appendContentEditObservations(observations, entity, {
    occurrenceKind, revisionOf, parentProviderEntityId = null, errorPrefix, verifyLastEditedAt = false
}) {
    if (!Array.isArray(entity.contentEdits)) {
        if (entity.lastEditedAt) {
            throw new Error(`${errorPrefix}_REQUIRE_EXHAUSTIVE_EDITS:${entity.id}`)
        }
        return
    }

    const ids = new Set();

    for (const edit of entity.contentEdits) {
        if (!edit?.id || !edit.editedAt || ids.has(edit.id)) {
            throw new Error(`${errorPrefix}_EDIT_ID_INVALID:${entity.id}`)
        }

        ids.add(edit.id);
        observations.push({
            providerEntityId    : entity.id,
            ...(parentProviderEntityId ? {parentProviderEntityId} : {}),
            occurrenceKind,
            occurrenceCoordinate: edit.id,
            occurredAt          : edit.editedAt,
            revisionOf,
            ...projectEditor(edit.editor)
        })
    }

    if (verifyLastEditedAt) {
        assertLastEditedAtMatch(entity, entity.contentEdits, `${errorPrefix}_LAST_EDIT_MISMATCH:${entity.id}`)
    }
}

/**
 * @summary Appends an unattributed snapshot-change marker when a root entity's `updatedAt` is
 * strictly newer than every granular occurrence captured for that root.
 * @param {Object[]} observations
 * @param {Object} root
 * @param {String} occurrenceKind
 * @param {String|null} [lossMarker=null]
 * @returns {void}
 */
export function appendSnapshotChangeObservation(observations, root, occurrenceKind, lossMarker = null) {
    if (!root.updatedAt) {
        return
    }

    const newestExplained = observations.reduce(
        (latest, observation) => observation.occurredAt > latest ? observation.occurredAt : latest,
        root.createdAt
    );

    if (root.updatedAt > newestExplained) {
        observations.push({
            providerEntityId    : root.id,
            occurrenceKind,
            occurrenceCoordinate: `${root.id}:snapshot:${root.updatedAt}`,
            occurredAt          : root.updatedAt,
            ...UNATTRIBUTED_ACTOR,
            ...(lossMarker ? {lossMarker} : {})
        })
    }
}

/**
 * @summary Renders identical GraphQL inline fragments across a list of union/interface member types.
 * @param {String[]} typeNames
 * @param {String} selection
 * @param {String} [indent='    ']
 * @returns {String}
 */
export function inlineFragments(typeNames, selection, indent = '    ') {
    return typeNames.map(typeName => `${indent}... on ${typeName} { ${selection} }`).join('\n')
}

/**
 * @summary Renders a GraphQL connection field selection with shared `pageInfo`.
 * @param {String} field
 * @param {String} args
 * @param {String} nodeSelection
 * @param {String|null} [header='totalCount']
 * @returns {String}
 */
export function connectionSelection(field, args, nodeSelection, header = 'totalCount') {
    const headerLine = header ? `\n          ${header}` : '';

    return `${field}(${args}) {${headerLine}
          ${PAGE_INFO_SELECTION}
          nodes { ${nodeSelection} }
        }`
}

/**
 * @summary Renders a creation-ordered repository root connection query.
 * @param {Object} options
 * @param {String} options.signature Operation name and GraphQL variable declarations.
 * @param {String} options.field Repository connection field name.
 * @param {String} options.args Connection argument list.
 * @param {String} options.nodeSelection Selection set inside `nodes { ... }`.
 * @param {Boolean} [options.includeTotalCount=true]
 * @returns {String}
 */
export function buildRepositoryConnectionQuery({signature, field, args, nodeSelection, includeTotalCount = true}) {
    const countLine = includeTotalCount ? '\n      totalCount' : '';

    return `
query ${signature} {
  repository(owner: $owner, name: $repo) {
    ${field}(${args}) {${countLine}
      ${PAGE_INFO_SELECTION}
      nodes {
        ${nodeSelection}
      }
    }
  }
}`
}

/**
 * @summary Renders a `node(id: $idVar)` inline-fragment continuation query for one entity type.
 * @param {Object} options
 * @param {String} options.signature Operation name and GraphQL variable declarations.
 * @param {String} options.idVariable Variable name without leading `$`.
 * @param {String} options.typeName GraphQL concrete type name.
 * @param {String} options.selection Selection set inside `... on TypeName { ... }`.
 * @returns {String}
 */
export function buildNodeSelectionQuery({signature, idVariable, typeName, selection}) {
    return `
query ${signature} {
  node(id: $${idVariable}) {
    ... on ${typeName} {
      ${selection}
    }
  }
}`
}

/**
 * @summary Builds a metadata-only GraphQL query for `userContentEdits` head hydration (`nodes`) or
 * cursor continuation (`node`) across one family's content entity types.
 * @param {Object} options
 * @param {String} options.operationName
 * @param {String[]} options.typeNames
 * @param {String} [options.extraFields='']
 * @param {Boolean} [options.batched=false]
 * @returns {String}
 */
export function buildContentEditsQuery({operationName, typeNames, extraFields = '', batched = false}) {
    const args      = batched ? 'first: $editPage' : 'first: $editPage, after: $after',
          selection = `
      id __typename createdAt updatedAt ${extraFields}includesCreatedEdit
      userContentEdits(${args}) {${USER_CONTENT_EDIT_CONNECTION_SELECTION}
      }`,
          signature = batched
              ? `query ${operationName}($ids: [ID!]!, $editPage: Int!)`
              : `query ${operationName}($entityId: ID!, $after: String, $editPage: Int!)`,
          rootField = batched ? 'nodes(ids: $ids)' : 'node(id: $entityId)';

    return `
${signature} {
  ${rootField} {
${inlineFragments(typeNames, selection)}
  }
}`
}

/**
 * @summary Builds a batched `nodes(ids: $ids)` revision-verification query carrying `id __typename`
 * plus family-specific inline fragments.
 * @param {String} operationName
 * @param {String} fragments
 * @returns {String}
 */
export function buildContentRevisionsQuery(operationName, fragments) {
    return `
query ${operationName}($ids: [ID!]!) {
  nodes(ids: $ids) {
    id __typename
${fragments}
  }
}`
}

/**
 * @summary Reads bounded GraphQL `nodes(ids: $ids)` batches and verifies each returned node's
 * identity, typename, and revision tokens while preserving exact input ordering.
 *
 * When `isolateNodeErrors` is `true`, a null/missing or duplicated node rejects only the affected
 * input entries so siblings in the same 100-node batch remain verifiable. When `false`, a missing
 * or duplicate node rejects every entry in that malformed batch with `batchInvalidError`.
 * @param {Object} options
 * @param {Object[]} options.entities
 * @param {Function} options.query
 * @param {String} options.document
 * @param {Object} [options.extraVariables={}]
 * @param {Set<String>} options.allowedTypenames
 * @param {String} options.batchInvalidError
 * @param {String} options.mutatedErrorPrefix
 * @param {String|null} [options.missingIdError=null]
 * @param {Function} [options.getNodeId]
 * @param {Boolean} [options.verifyCreatedAt=false]
 * @param {Boolean} [options.isolateNodeErrors=false]
 * @param {Function} [options.projectValue]
 * @param {Number} [options.batchSize=GRAPHQL_NODE_BATCH_SIZE]
 * @returns {Promise<Object[]>} One ordered settled outcome per input entity.
 */
export async function fetchVerifiedEntityNodes({
    entities, query, document, extraVariables = {}, allowedTypenames,
    batchInvalidError, mutatedErrorPrefix, missingIdError = null,
    getNodeId = entity => entity?.nodeId ?? entity?.id,
    verifyCreatedAt = false, isolateNodeErrors = false,
    projectValue = (entity, node) => node, batchSize = GRAPHQL_NODE_BATCH_SIZE
}) {
    const outcomes = new Array(entities.length),
          reject   = (entries, reason) => entries.forEach(({index}) => {
              outcomes[index] = {status: 'rejected', reason}
          });

    for (let offset = 0; offset < entities.length; offset += batchSize) {
        const valid = [];

        for (let i = 0; i < batchSize && offset + i < entities.length; i++) {
            const index  = offset + i,
                  entity = entities[index],
                  nodeId = getNodeId(entity);

            if (missingIdError && (typeof nodeId !== 'string' || !nodeId)) {
                outcomes[index] = {status: 'rejected', reason: missingIdError}
            } else {
                valid.push({entity, index, nodeId})
            }
        }

        if (!valid.length) {
            continue
        }

        let nodes;

        try {
            nodes = (await query(document, {ids: valid.map(entry => entry.nodeId), ...extraVariables}))?.nodes
        } catch (error) {
            reject(valid, errorMessage(error));
            continue
        }

        if (!Array.isArray(nodes) || nodes.length !== valid.length) {
            reject(valid, batchInvalidError);
            continue
        }

        const nodesById  = new Map(),
              duplicates = new Set();
        let   batchError = false;

        for (const node of nodes) {
            if (!node?.id || nodesById.has(node.id)) {
                if (!isolateNodeErrors) {
                    reject(valid, batchInvalidError);
                    batchError = true;
                    break
                }
                if (node?.id) {
                    duplicates.add(node.id)
                }
                continue
            }

            nodesById.set(node.id, node)
        }

        if (batchError) {
            continue
        }

        for (const {entity, index, nodeId} of valid) {
            const node = nodesById.get(nodeId);

            if (!node || duplicates.has(nodeId) || !allowedTypenames.has(node.__typename) ||
                node.updatedAt !== entity.updatedAt || (verifyCreatedAt && node.createdAt !== entity.createdAt)) {
                outcomes[index] = {status: 'rejected', reason: `${mutatedErrorPrefix}:${entity.id}`}
            } else {
                outcomes[index] = {status: 'fulfilled', value: projectValue(entity, node)}
            }
        }
    }

    return outcomes
}

/**
 * @summary Orchestrates one registered-source reconciliation pass: enforces ACTIVE registration,
 * reads the admission checkpoint as a CAS basis (never a resume cursor), diffs prior vs current
 * inventory against optional provider deletion evidence, assembles one metadata-only neutral batch,
 * and delegates durable checkpoint advancement solely to admission.
 * @param {Object} options
 * @param {String} options.sourceInstanceId
 * @param {String} options.resourceFamily
 * @param {String} options.batchId
 * @param {String} [options.observedAt]
 * @param {String} options.inactiveSourceError
 * @param {Object} options.registryService
 * @param {Object} options.admissionService
 * @param {Function} options.acquireDeletionEvidence
 * @param {Function} options.run
 * @param {String} [options.rootOccurrenceKind] Default prior/current inventory filter when selectors are omitted.
 * @param {Function} [options.selectPriorInventory]
 * @param {Function} [options.selectCurrentInventory]
 * @param {Function} [options.selectAbsenceInventory]
 * @param {Function|null} [options.projectDeletionObservations=null] Optional multi-kind deletion mapper;
 * when supplied, its observations are appended and `deleted: []` is passed to `assembleIssueBatch`.
 * @param {String} [options.adapterSchemaVersion]
 * @param {String} [options.providerStateSchemaVersion]
 * @param {String} [options.deletionOccurrenceKind]
 * @returns {Promise<Object>} Admission receipt.
 */
export async function reconcileRegisteredSource({
    sourceInstanceId, resourceFamily, batchId, observedAt, inactiveSourceError,
    registryService, admissionService, acquireDeletionEvidence, run, rootOccurrenceKind,
    selectPriorInventory        = prior => prior
        .filter(o => o.occurrenceKind === rootOccurrenceKind)
        .map(o => o.providerEntityId),
    selectCurrentInventory      = result => result.currentInventory ?? result.observations
        .filter(o => o.occurrenceKind === rootOccurrenceKind)
        .map(o => o.providerEntityId),
    selectAbsenceInventory      = (_, currentInventory) => currentInventory,
    projectDeletionObservations = null,
    adapterSchemaVersion, providerStateSchemaVersion, deletionOccurrenceKind
}) {
    const registration = registryService.getRegistration(sourceInstanceId);

    if (!registration || registration.lifecycleState !== 'ACTIVE') {
        throw new Error(inactiveSourceError)
    }

    // The durable checkpoint is the admission CAS basis, never a resume cursor. Mutable roots
    // and their child families must be re-enumerated from genesis on every pass.
    const checkpoint            = admissionService.getCheckpoint(sourceInstanceId, resourceFamily),
          baseCheckpointVersion = checkpoint?.checkpointVersion ?? 0,
          baseInventoryHash     = checkpoint?.inventoryHash     ?? null,
          priorObservations     = admissionService.listObservations(sourceInstanceId),
          priorInventory        = selectPriorInventory(priorObservations),
          runnerResult          = await run(),
          currentInventory      = selectCurrentInventory(runnerResult),
          absenceInventory      = selectAbsenceInventory(runnerResult, currentInventory),
          currentSet            = new Set(absenceInventory),
          vanished              = priorInventory.filter(id => !currentSet.has(id)),
          deletionEvidenceById  = vanished.length ? await acquireDeletionEvidence(vanished) : {},
          absences              = classifyAbsences(priorInventory, absenceInventory, deletionEvidenceById),
          resolvedObservedAt    = observedAt ?? new Date().toISOString();

    let batchRunnerResult = runnerResult,
        batchAbsences     = absences;

    if (projectDeletionObservations) {
        const deletionObservations = projectDeletionObservations({absences, priorObservations, observedAt: resolvedObservedAt});

        batchRunnerResult = {...runnerResult, observations: [...runnerResult.observations, ...deletionObservations]};
        batchAbsences     = {...absences, deleted: []}
    }

    const batch = assembleIssueBatch({
        sourceInstanceId,
        resourceFamily,
        registrationEpoch: registration.registrationEpoch,
        baseCheckpointVersion,
        baseInventoryHash,
        runnerResult     : batchRunnerResult,
        absences         : batchAbsences,
        currentInventory,
        batchId,
        observedAt       : resolvedObservedAt,
        ...(adapterSchemaVersion       ? {adapterSchemaVersion}       : {}),
        ...(providerStateSchemaVersion ? {providerStateSchemaVersion} : {}),
        ...(deletionOccurrenceKind     ? {deletionOccurrenceKind}     : {})
    });

    // Admission owns receipt persistence and the only durable checkpoint transition.
    return admissionService.admitBatch(batch)
}
