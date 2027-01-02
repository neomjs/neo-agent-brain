import crypto                                                    from 'node:crypto';
import Base                                                      from 'neo.mjs/src/core/Base.mjs';
import AiConfig                                                  from '../../config.mjs';
import GalleryService                                            from './acp/GalleryService.mjs';
import LoginService                                              from './acp/LoginService.mjs';
import OptionService                                             from './acp/OptionService.mjs';
import PermissionService                                         from './acp/PermissionService.mjs';
import PromptService                                             from './acp/PromptService.mjs';
import {listSeatTranscriptsFromHost, readSeatTranscriptFromHost} from './acp/transcriptStore.mjs';
import {readSeatUsageFromHost}                                   from './acp/usageStore.mjs';
import boundRosterRead                                           from './boundRosterRead.mjs';
import FleetManager, {resolveBoundPlaneEndpoint}                 from './FleetManager.mjs';
import FleetRegistryService                                      from './FleetRegistryService.mjs';
import FleetTenantService                                        from './FleetTenantService.mjs';
import {resolveIdentityDisplay}                                  from './resolveIdentityDisplay.mjs';
import {configureCompactWindow}                                  from './seatCompactWindow.mjs';
import {managedMemorySource, seatHoldsMemory}                    from './seatMemoryImport.mjs';

import {LAUNCHABLE_HARNESS_TYPES, getHarnessAuthMode} from './deriveHarnessLaunchSpec.mjs';
import {launchRefusalOf}                              from '../../../src/fleet/contract/launchAuthority.mjs';

import {createFleetMailboxMirrorRow, createFleetMailboxMirrorSnapshot, DEFAULT_FLEET_MAILBOX_MIRROR_LIMIT, MAX_FLEET_MAILBOX_MIRROR_LIMIT} from './fleetMailboxMirrorAdapter.mjs';
import {normalizeMailboxObserver}                                                                                                          from '../memory-core/helpers/mailboxObservation.mjs';

import {createFleetCockpitStatus, createFleetRosterCapabilities, createNotWiredCapability}                                                     from './fleetCockpitStatus.mjs';
import {sameOperatorPresence, writeOperatorPresenceRecord}                                                                                     from './operatorPresenceRecord.mjs';
import {invokeSeatSleep}                                                                                                                       from './seatSleepControl.mjs';
import {createAdmittedPublishFamilyResolver, createPublishExecutor, createPublishSwitchStore}                                                  from './publishExecutor.mjs';
import {askPublishApprovalConfirmation, askPublishSwitchConfirmation}                                                                          from './publishConfirmation.mjs';
import {isSeatFamilyIdentifier, parseSeatFamilyDetailQuery, relayManualFamilyAct, seatFamilyDetailUnavailable, unwiredManualFamilyActResponse} from './familyManualAct.mjs';
import {createNotApplicableModelLaneState, refuseUnwiredModelLaneSet}                                                                          from './modelLaneService.mjs';
import {FLEET_COCKPIT_SOURCES}                                                                                                                 from '../../../src/fleet/contract/cockpit.mjs';
import {parseRestartAgentWireRequest, parseStartAgentWireRequest}                                                                              from '../../../src/fleet/contract/wire.mjs';

/**
 * The callers whose refusals a start or restart answers as data: the manager's start gate, the
 * provisioned start and the lifecycle spawn. They word a refusal from authored text and configured
 * values, never from a caught error's message.
 * @type {String[]}
 */
const START_REFUSAL_CALLERS = Object.freeze([
    'FleetManager.startAgent', 'FleetManager.restartAgent', 'startAgentProvisioned', 'FleetLifecycleService.start',
    'FleetLifecycleService.assertRemoteMcpCapability', 'FleetLifecycleService.resolveAntigravityStartContext'
]);

/**
 * The declaration fields a host in plane mode applies exactly as the plane accepted them, defaults
 * included. Everything else on its copy is this host's own: the PAT it starts the seat with, who launches
 * it here, and what it derives itself, such as its seat home.
 * @type {String[]}
 */
const PLANE_DECLARATION_FIELDS = Object.freeze([
    'id', 'githubUsername', 'harnessType', 'acpAgent', 'acpVersion', 'forge', 'forgeHost', 'gitName', 'gitEmail',
    'memoryImport', 'metadata', 'modelProvider', 'mcpServers', 'mcpTarget'
]);

/**
 * Caller-supplied identity keys stripped at the bridge boundary from `editPublishRequest` patches.
 * @type {Set<String>}
 */
const PUBLISH_PATCH_IDENTITY_KEYS = new Set([
    'from', 'editedBy', 'createdBy', 'approvedBy', 'actor', 'who', 'sender', 'viewer', 'viewerIdentity'
]);

/** @summary Reports whether `value` is a non-null, non-array object. @private */
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** @summary Reports whether `value` is a non-blank string. @private */
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;

/** @summary Reports whether `target` names a concrete remote MCP tenant selection. @private */
const isTenantMcpTarget = target => target?.kind === 'tenant' && isNonEmptyString(target.tenantId);

/** @summary Copies whitelisted properties from `source` matching `predicate`. @private */
const pickKeys = (source, keys, predicate = value => value !== undefined) =>
    Object.fromEntries(keys.filter(key => predicate(source[key], key)).map(key => [key, source[key]]));

/** @summary Copies whitelisted string properties from `source`, optionally skipping empty strings. @private */
const pickStrings = (source, keys, {nonEmpty = false} = {}) =>
    pickKeys(source, keys, value => typeof value === 'string' && (!nonEmpty || value.length > 0));

/**
 * @summary Delegates a read-observe or runtime-write verb to an optional injected source, returning an unavailable or not-wired envelope when absent.
 * @private
 */
function delegateReadSource(source, method, params, label, fallback = null) {
    if (typeof source?.[method] === 'function') {
        return source[method](params)
    }

    const reason = `fleet ${label} source not wired`;

    return fallback === null
        ? {status: 'not-wired', reason}
        : {capability: {state: 'unavailable', reason}, ...(typeof fallback === 'function' ? fallback() : fallback)}
}

/** @summary Builds the viewer-scoped paged unavailable fallback body for memory and turn reads. @private */
const unavailablePagedRead = (idKey, idValue, page, itemsKey, tail) =>
    ({viewer: null, [idKey]: idValue || null, page, [itemsKey]: [], count: 0, ...tail});

/** @summary Reads the fleet registry's custody directory when `getDataDir` is exposed. @private */
const getCustodyDir = bridge => {
    const registry = bridge.getRegistry();
    return typeof registry?.getDataDir === 'function' ? registry.getDataDir() : null
};

/**
 * @summary Memoizes `target[valueKey]` while `deps` match `target[depsKey]` by `===`, rebuilding on mismatch or external reset.
 * @private
 */
function memoizeWithDeps(target, valueKey, depsKey, deps, create) {
    const prev = target[depsKey];

    if (!target[valueKey] || !prev || prev.length !== deps.length || deps.some((dep, i) => dep !== prev[i])) {
        target[depsKey]  = deps;
        target[valueKey] = create()
    }

    return target[valueKey]
}

/**
 * @summary Runs `run(executor)` when `executor[method]` is wired, otherwise returns the not-wired refusal envelope.
 * @private
 */
function requirePublishExecutor(bridge, method, run) {
    const executor = bridge.getPublishExecutor();

    return typeof executor?.[method] === 'function'
        ? run(executor)
        : {status: 'not-wired', reason: 'fleet: publish executor not wired'}
}

/**
 * @summary Executes one operator publish-mutation verb on `composeWriter`, bumping the questions cache on success and mapping thrown refusals.
 * @private
 */
async function runPublishWrite(writer, {op, unwiredLabel, params, buildPayload, refusedFallback}) {
    if (typeof writer?.[op] !== 'function') {
        return {status: 'not-wired', reason: `fleet: operator publish ${unwiredLabel} writer not wired`}
    }

    const targetId = params?.taskId ?? params?.messageId;

    if (!isNonEmptyString(targetId)) {
        return {status: 'rejected', reason: `${op}: taskId / messageId must be a non-empty string`}
    }

    const fields = buildPayload(params);

    if (fields?.status === 'rejected') {
        return fields
    }

    const id = targetId.trim();

    try {
        const result = await writer[op]({taskId: id, messageId: id, ...fields});

        questionsCacheEpoch++;
        return result
    } catch (error) {
        const code = error?.code || 'refused';

        return {ok: false, refused: code, code, reason: error?.message || refusedFallback}
    }
}

/**
 * @summary Normalizes a mailbox observer descriptor without throwing, returning `{observer}` or `{error}`.
 * @private
 */
function parseMailboxObserver(observer) {
    try {
        return {observer: normalizeMailboxObserver(observer)}
    } catch (error) {
        return {error: error?.message ?? 'observer is invalid'}
    }
}

/**
 * @summary Relays a manual seat-family confirm/correct act to `planeFleet` when bound, or delegates to `manualFamilyActHandler` with fail-closed fallback.
 * @private
 */
function dispatchManualFamilyAct(bridge, verb, methodName, params, admission) {
    if (bridge.planeFleet) {
        return relayManualFamilyAct(verb, params,
            seatId => bridge.getRegistry().getDefinition(seatId)?.planeBindingIncarnation,
            request => bridge.planeFleet[methodName](request))
    }

    return bridge.manualFamilyActHandler?.[methodName]?.(params, admission)
        ?? unwiredManualFamilyActResponse(verb, params, admission)
}

/**
 * @summary Parses an optional structured start or restart wire request and runs it through {@link startOutcome}.
 * @private
 */
async function dispatchStartRequest(bridge, method, parseRequest, request) {
    if (typeof request === 'string') return startOutcome(() => bridge.getManager()[method](request));

    const parsed = parseRequest(request);

    return parsed.status === 'rejected'
        ? parsed
        : startOutcome(() => bridge.getManager()[method](parsed.agentId, parsed.options))
}

/**
 * @summary Compares two secret strings in constant time over fixed-width SHA-256 digests.
 * @private
 */
function timingSafeEqualStrings(left, right) {
    const
        leftDigest  = crypto.createHash('sha256').update(left, 'utf8').digest(),
        rightDigest = crypto.createHash('sha256').update(right, 'utf8').digest();

    return crypto.timingSafeEqual(leftDigest, rightDigest)
}

/**
 * @summary Routes one own-inbox verb to its primitive on the operator-mailbox seam. The verbs build
 * `args` field by field, so no identity-shaped field crosses; a missing message id, or the verb's
 * own `invalid` reason, is rejected before the primitive runs.
 * @param {Object|null} seam      The bridge's `composeWriter`.
 * @param {String}      primitive `getMessage`, `markRead` or `transitionTask`.
 * @param {*}           messageId The wire's message id.
 * @param {Object}      args      The primitive's argument object.
 * @param {String|null} [invalid] Why the verb's other params are refused, or `null`.
 * @returns {Promise<Object>|Object}
 */
function callOwnInbox(seam, primitive, messageId, args, invalid = null) {
    if (typeof seam?.[primitive] !== 'function') {
        return {status: 'not-wired', reason: `fleet: operator inbox ${primitive} not wired`}
    }

    if (typeof messageId !== 'string' || !messageId) {
        return {status: 'rejected', reason: `${primitive}: messageId must be a non-empty string`}
    }

    return invalid ? {status: 'rejected', reason: `${primitive}: ${invalid}`} : seam[primitive](args)
}

/**
 * The Task states that still wait for their recipient: an open question.
 * @type {String[]}
 */
const OPEN_TASK_STATES = Object.freeze(['InputRequired', 'Submitted', 'Working']);

/**
 * The question views the Fleet reads through the seam: the open questions, highest priority then oldest first,
 * and the questions that expired within the Memory Core's ask span, newest expiry first. The span stays the
 * Memory Core's: the expired view asks for it and reads back the window it applied.
 * @type {Readonly<Object>}
 */
const QUESTION_VIEWS = Object.freeze({
    open   : Object.freeze({label: 'open-questions',    noun: 'open questions',    filter: {taskStates: OPEN_TASK_STATES, taskOrder: 'priority-age'}}),
    expired: Object.freeze({label: 'expired-questions', noun: 'expired questions', filter: {taskStates: ['Expired'], expiredWithinSpan: true}})
});

const QUESTIONS_CACHE_BY_WRITER = new WeakMap();
let   questionsCacheEpoch       = 0;

/**
 * @summary Invalidates retained `fleetOpenWork().questions` snapshots across viewers so the next read queries fresh counts.
 */
export function invalidateFleetQuestionsCache() {
    questionsCacheEpoch++
}

/**
 * @summary Settles a promise-or-value and invalidates the retained `questions` cache once an accepted write completes.
 * @param {Promise<*>|*} outcome
 * @returns {Promise<*>|*}
 * @private
 */
function invalidateQuestionsAfter(outcome) {
    const bump = value => {
        if (value && value.status !== 'not-wired' && value.status !== 'rejected') questionsCacheEpoch++;
        return value
    };

    return typeof outcome?.then === 'function' ? outcome.then(bump) : bump(outcome)
}

/**
 * @summary Clamps a question read's page to the mailbox mirror's bounds.
 * @param {Object} [params] `{limit, offset}`.
 * @returns {{limit: Number, offset: Number}}
 */
function questionPage(params) {
    const {limit, offset} = params ?? {};

    return {
        limit : Number.isInteger(limit) ? Math.min(Math.max(limit, 1), MAX_FLEET_MAILBOX_MIRROR_LIMIT) : DEFAULT_FLEET_MAILBOX_MIRROR_LIMIT,
        offset: Number.isInteger(offset) && offset > 0 ? offset : 0
    }
}

/**
 * @summary Reads one view of the viewer's questions through the operator-mailbox seam ({@link QUESTION_VIEWS}):
 * its A2A Tasks in the view's states, archived ones included, with the complete count. The seam reads under
 * the transport-stamped identity, so no identity crosses here. Only its `observeMessages` serves, a read that
 * never records `seenAt`: a Fleet read is an observation, and a seen mark it left would let a mark-all-read drain
 * a question the operator never displayed. A seam without one, or a failed read, answers `unavailable` with its
 * reason, never an empty list or a zero. The page is the mailbox's own window (its applied `limit` and
 * `offset`, and `hasMore` from its `truncated`): it advances by the rows storage served, so a row the graph could
 * not project never ends a middle page or extends a final one. `capturedAt` is when the read answered: the age a
 * view judges the list's freshness by. The expired view also carries `since`, the window start the Memory Core
 * applied; a plane that answers it without one ignored the window, and its count would hold every expiry ever.
 * @param {Object|null} seam The bridge's `composeWriter`.
 * @param {{limit: Number, offset: Number}} page
 * @param {Object} [view=QUESTION_VIEWS.open]
 * @param {Object} [options={}]
 * @param {Number|null} [options.timeoutMs=null] Optional axis deadline in ms; when finite and positive,
 *     bounded via {@link module:ai/services/fleet/boundRosterRead} so expired waits degrade only this view.
 * @returns {Promise<Object>} `{state, reason, count, rows, page, capturedAt}`, plus `since` for the expired view.
 */
async function readOwnQuestions(seam, page, view = QUESTION_VIEWS.open, {timeoutMs = null} = {}) {
    const
        windowed    = view.filter.expiredWithinSpan === true,
        unavailable = reason => ({
            state: 'unavailable', reason, count: null, rows: [], page: {...page, count: 0, hasMore: false}, capturedAt: new Date().toISOString(),
            ...(windowed ? {since: null} : {})
        });

    if (typeof seam?.observeMessages !== 'function') {
        return unavailable(`fleet: no read here lists the ${view.noun} without marking them seen`)
    }

    let answer;

    try {
        const observe = () => seam.observeMessages({
            box            : 'inbox',
            status         : 'all',
            includeArchived: true,
            ...view.filter,
            limit : page.limit,
            offset: page.offset
        });

        answer = await (Number.isFinite(timeoutMs) && timeoutMs > 0
            ? boundRosterRead(observe, view.label, timeoutMs)()
            : observe())
    } catch (error) {
        if (error?.code === 'FLEET_AXIS_TIMEOUT') {
            return unavailable(`fleet: the ${view.label} read timed out after ${timeoutMs} ms`)
        }
        console.error(`[fleet] the ${view.label} read failed:`, error);
        return unavailable(`fleet: the ${view.label} read failed`)
    }

    const invalid = !Number.isInteger(answer?.totalCount) || !Array.isArray(answer?.messages) ? 'a complete count'
        : typeof answer.truncated !== 'boolean' ? 'its continuation'
        : windowed && typeof answer.expiredSince !== 'string' ? 'its window'
        : null;

    if (invalid) {
        return unavailable(`fleet: the ${view.label} read answered without ${invalid}`)
    }

    const observedAt = new Date().toISOString(),
          rows       = answer.messages.filter(Boolean).map(message => createFleetMailboxMirrorRow(message, observedAt));

    return {
        state : 'ok',
        reason: null,
        count : answer.totalCount,
        rows,
        page  : {
            limit  : Number.isInteger(answer.limit)  ? answer.limit  : page.limit,
            offset : Number.isInteger(answer.offset) ? answer.offset : page.offset,
            count  : rows.length,
            hasMore: answer.truncated
        },
        capturedAt: observedAt,
        ...(windowed ? {since: answer.expiredSince} : {})
    }
}

/**
 * @summary Reads or serves retained `{open, expired}` question counts for `fleetOpenWork`, keyed by `(composeWriter, viewerIdentity)`
 * and coalescing concurrent reads within `maxAgeMs`. Unbound viewers and `unavailable` responses never cache.
 * @param {Object} bridge
 * @param {Object} [options={}]
 * @param {Number|null} [options.timeoutMs=null]
 * @param {Number} [options.maxAgeMs=0]
 * @param {Function} [options.now=Date.now]
 * @returns {Promise<Object>}
 * @private
 */
async function readRetainedQuestions(bridge, {timeoutMs = null, maxAgeMs = 0, now = Date.now} = {}) {
    const writer         = bridge?.composeWriter ?? null,
          viewerIdentity = typeof bridge?.viewerIdentitySource?.resolveViewerIdentity === 'function'
              ? bridge.viewerIdentitySource.resolveViewerIdentity()
              : null,
          clock          = typeof now === 'function' ? now : Date.now,
          nowMs          = () => {
              const value = clock();
              return typeof value === 'number' ? value : new Date(value).getTime()
          },
          fetchPair      = async () => {
              const page            = {limit: 1, offset: 0},
                    [open, expired] = await Promise.all([
                        readOwnQuestions(writer, page, QUESTION_VIEWS.open,    {timeoutMs}),
                        readOwnQuestions(writer, page, QUESTION_VIEWS.expired, {timeoutMs})
                    ]);

              return {
                  state  : open.state,
                  count  : open.count,
                  reason : open.reason,
                  expired: {state: expired.state, count: expired.count, since: expired.since, reason: expired.reason}
              }
          };

    if (!writer || typeof viewerIdentity !== 'string' || !viewerIdentity || !(Number.isFinite(maxAgeMs) && maxAgeMs >= 0)) {
        return fetchPair()
    }

    const byViewer = QUESTIONS_CACHE_BY_WRITER.get(writer) ?? QUESTIONS_CACHE_BY_WRITER.set(writer, new Map()).get(writer),
          entry    = byViewer.get(viewerIdentity);

    if (maxAgeMs > 0 && entry?.epoch === questionsCacheEpoch && entry.value && nowMs() - entry.settledAtMs <= maxAgeMs) {
        return entry.value
    }

    if (entry?.inFlight && entry.inFlightEpoch === questionsCacheEpoch) {
        return entry.inFlight
    }

    const startEpoch = questionsCacheEpoch,
          inFlight   = (async () => {
              try {
                  const questions = await fetchPair();

                  if (maxAgeMs > 0 && startEpoch === questionsCacheEpoch && questions.state === 'ok' && questions.expired.state === 'ok') {
                      byViewer.set(viewerIdentity, {
                          value        : questions,
                          settledAtMs  : nowMs(),
                          epoch        : startEpoch,
                          inFlight     : null,
                          inFlightEpoch: startEpoch
                      })
                  }

                  return questions
              } finally {
                  const current = byViewer.get(viewerIdentity);

                  if (current?.inFlight === inFlight) current.inFlight = null
              }
          })();

    byViewer.set(viewerIdentity, {...(entry ?? {}), inFlight, inFlightEpoch: startEpoch});

    return inFlight
}

/**
 * The list filters an observer may apply without choosing a viewer or subject identity. `fromIdentity` only
 * narrows the admitted observer population; it never changes who is admitted.
 * @type {Readonly<String[]>}
 */
const MAILBOX_OBSERVER_LIST_FILTERS = Object.freeze([
    'box', 'status', 'fromIdentity', 'threadId', 'taggedConcepts', 'taskStates', 'taskOrder', 'since', 'directOnly', 'projection', 'includeArchived'
]);

/** Caller identity selectors are not part of observer filtering or admission. */
const MAILBOX_OBSERVER_IDENTITY_FIELDS = Object.freeze([
    'to', 'subjectAgentId', 'viewerIdentity'
]);

/**
 * @summary Whitelist one observer page and its read filters; no viewer or subject claim crosses the writer seam.
 * @param {Object} params Fleet bridge params.
 * @param {Object} observer The validated observer scope.
 * @returns {Object}
 */
function mailboxObserverListArgs(params, observer) {
    return {
        observer,
        limit : params.limit  === undefined ? DEFAULT_FLEET_MAILBOX_MIRROR_LIMIT : params.limit,
        offset: params.offset === undefined ? 0 : params.offset,
        ...pickKeys(params, MAILBOX_OBSERVER_LIST_FILTERS)
    }
}

/**
 * The fields a start refusal may carry beside its reason, each only when the refusal names it: a typed
 * code, the step that stopped, and a memory import's source and destination, which the reason no longer
 * spells out. Nothing else of the error crosses.
 * @type {String[]}
 */
const START_REFUSAL_FIELDS = Object.freeze(['code', 'step', 'source', 'destination', 'cause', 'surface', 'credentialRefusal']);

/**
 * The workspace preparation error's codes, the only part of it the wire carries. Its producer stays
 * unimported here (the plan/apply composer keeps one production caller); a spec pins this list to it.
 * @type {String[]}
 */
const WORKSPACE_PREPARATION_CODES = Object.freeze([
    'FLEET_WORKSPACE_DIVERGENT', 'FLEET_WORKSPACE_PREPARATION_FAILED', 'FLEET_WORKSPACE_UNSUPPORTED'
]);

/**
 * @summary A refusal its caller names (`<caller>: <rule>`) as a domain outcome. The wire keeps those
 * inside `result` (`src/fleet/contract/wire.mjs`); the dispatcher turns any throw into a bare
 * `operation-failed`.
 * @param {Error}           error
 * @param {String|String[]} callers The refusing function(s), e.g. `FleetManager.setRepos`.
 * @returns {{status: 'rejected', reason: String}|null} `null` for any other failure.
 * @private
 */
function rejectionOf(error, callers) {
    const caller = [callers].flat().find(name => error?.message?.startsWith(`${name}:`));

    return caller
        ? {status: 'rejected', reason: error.message.slice(caller.length + 1).trim()}
        : null
}

/**
 * @summary Returns the controlled rejection if `error` is a named refusal from `callers`, otherwise rethrows.
 * @param {Error}           error
 * @param {String|String[]} callers
 * @returns {{status: 'rejected', reason: String}}
 * @private
 */
function rethrowUnlessRejection(error, callers) {
    const rejection = rejectionOf(error, callers);

    if (rejection) return rejection;

    throw error
}

/**
 * The Task moves `MailboxService.transitionTask` refuses by throwing, recognized by the fixed shape of its
 * message. Only a code, a fixed reason, the caller's role and two state names cross the wire; the message
 * never does. Its other throws are faults, which the dispatcher keeps generic. A spec pins each shape to the
 * primitive's source.
 * @type {Object[]}
 */
const TASK_REFUSALS = Object.freeze([
    {code: 'invalid-state',      pattern: /^Invalid new task state: /,                                                      reason: () => 'that is not a Task state'},
    {code: 'task-not-found',     pattern: /^Task not found: /,                                                              reason: () => 'no Task has that id'},
    {code: 'not-a-task',         pattern: /^Message \S+ is not an A2A Task /,                                               reason: () => 'that message carries no Task'},
    {code: 'not-a-participant',  pattern: /^Unauthorized: \S+ is neither originator nor assignee for task /,                reason: () => "only the Task's originator or assignee can move it"},
    {code: 'transition-refused', pattern: /^Unauthorized: \S+ as ((?:originator|assignee)(?: and (?:originator|assignee))?) cannot transition `(\w+) → (\w+)`(?:; allowed next states? for (?:originator|assignee)(?: and (?:originator|assignee))?: [\w, ]+)?$/, reason: ([, role, from, to]) => `the ${role} cannot move this Task from ${from} to ${to}`}
]);

/**
 * @summary A Task move the primitive refused, as a domain outcome in its own refusal shape. A plane answers
 * the same throw as its tool-error text (`Error executing transition_task: …`).
 * @param {Error} error
 * @returns {{success: false, rowsAffected: 0, code: String, reason: String}|null} `null` for any other failure.
 * @private
 */
function taskRefusalOf(error) {
    const message = String(error?.message ?? '').replace(/^Error executing transition_task: /, '');

    for (const {code, pattern, reason} of TASK_REFUSALS) {
        const match = pattern.exec(message);

        if (match) return {success: false, rowsAffected: 0, code, reason: reason(match)}
    }

    return null
}

/**
 * @summary A provisioned start or restart as a domain outcome: the lifecycle record resolves, a refusal
 * its start path names is rejected, a workspace that could not be prepared answers its declared code
 * (never its message, which can carry local paths) and writes message, artifact and cause to the Fleet
 * log the reason points at, and any other failure rethrows. The preparation error is matched by name, so
 * the plan/apply composer keeps its one production caller. A named refusal carries its
 * {@link START_REFUSAL_FIELDS} beside the reason. A Start bounded out of a held runtime lease answers
 * its own message, which names the holder and never carries the lease token.
 * @param {Function} start Resolves the agent's lifecycle status.
 * @returns {Promise<Object>} the lifecycle status, or `{status: 'rejected', reason, code?, step?, source?, destination?}`.
 * @private
 */
async function startOutcome(start) {
    try {
        return await start()
    } catch (error) {
        if (error?.name === 'ManagedWorkspacePreparationError' && WORKSPACE_PREPARATION_CODES.includes(error.code)) {
            // local paths and state only: the artifact never carries file contents or secret values
            console.warn('[fleet] Start refused:', [error.message, error.artifact && JSON.stringify(error.artifact),
                error.cause?.message && `cause: ${error.cause.message}`].filter(Boolean).join(' · '));

            return {status: 'rejected', reason: `the seat's workspace could not be prepared (${error.code}); the Fleet log names the artifact.`}
        }

        if ((error?.name === 'RuntimeReferencesHeldError' && error.code === 'RUNTIME_REFERENCES_HELD') || error?.isCodexHookRefusal) {
            return {status: 'rejected', code: error.code, reason: error.message}
        }

        const rejection = rejectionOf(error, START_REFUSAL_CALLERS);

        if (rejection) {
            START_REFUSAL_FIELDS.forEach(field => {error[field] != null && (rejection[field] = error[field])});
            return rejection
        }

        throw error
    }
}

/**
 * @summary A manager definition-update as a domain outcome: the updated definition is accepted, an
 * unknown agent or a refusal `caller` names is rejected, and any other failure rethrows.
 * @param {Function} update Returns the updated public definition, or `null` for an unknown agent.
 * @param {String}   id
 * @param {String}   caller The manager function whose refusals answer as data.
 * @returns {{status: 'accepted', agent: Object}|{status: 'rejected', reason: String}}
 * @private
 */
function definitionOutcome(update, id, caller) {
    try {
        const agent = update();

        return agent
            ? {status: 'accepted', agent}
            : {status: 'rejected', reason: `Unknown agent '${id ?? ''}'.`}
    } catch (error) {
        return rethrowUnlessRejection(error, caller)
    }
}

/**
 * @class Neo.ai.services.fleet.FleetControlBridge
 * @extends Neo.core.Base
 * @singleton
 *
 * @summary
 * The single Body-reachable control surface of the Fleet Manager — the capability **allowlist** a
 * transport (the dev-server app↔fleet server, or the Electron shell's in-process object inject)
 * exposes to Agent Institution's settings surface. It composes the two Brain-side singletons into ONE
 * contract: the `define / list / get` half from {@link Neo.ai.services.fleet.FleetRegistryService}
 * and the `start / stop / restart / remove / status` lifecycle half from
 * {@link Neo.ai.services.fleet.FleetManager}. This is the middle of the operator loop
 * *define agents → start/stop → repos managed under the hood* that the Fleet Manager MVP still
 * lacked: the services self-wire and the pane exists, but nothing composed a single surface for a
 * transport to carry between them.
 *
 * **Why a dedicated surface, not "expose the singletons":** this bridge is the trust boundary
 * between the Body (browser-reachable) and the Brain (Node, secret-holding). It enumerates EXACTLY
 * the operations the pane may invoke and deliberately OMITS the Brain-internal secret paths —
 * `resolveCredential` (the only raw-PAT accessor), `mintBridgeToken`, `getSigningKey`. A transport
 * that serves ONLY this surface therefore cannot be tricked into decrypting a PAT even by a forged
 * request: the capability is simply not on the surface. The PAT rides IN through {@link #defineAgent}
 * (the registry stores it encrypted) and never comes back out — {@link FleetRegistryService}'s
 * two-hemisphere rule, preserved here by re-exposing only its `toPublic`-returning methods.
 *
 * **Transport-agnostic seam.** The same instance backs Option B (a dev-server app↔fleet transport,
 * the finish-now PoC path) and Option A (the Electron shell's in-process direct inject, the product
 * target). Neither transport reaches the singletons directly; both bind to this allowlist.
 *
 * **Consistency invariant.** In production the injectable `registry` / `manager` seams both resolve
 * to their singletons, and {@link FleetManager} keys its lifecycle off the same
 * `FleetRegistryService` singleton — so a `defineAgent` and a subsequent `startAgent` operate on ONE
 * agent set. Tests that inject stubs MUST inject a consistent pair.
 */
class FleetControlBridge extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.FleetControlBridge'
         * @protected
         */
        className: 'Neo.ai.services.fleet.FleetControlBridge',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Registry collaborator — the `define / list / get` half. Defaults (via {@link getRegistry}) to
     * the `FleetRegistryService` singleton; inject a stub in tests. A **plain field**, mirroring the
     * sibling `FleetManager.lifecycleService` injectable-seam shape, not reactive config.
     * @member {Object|null} registry=null
     */
    registry = null
    /**
     * Lifecycle collaborator — the `start / stop / restart / remove / status` half. Defaults (via
     * {@link getManager}) to the `FleetManager` singleton; inject a stub in tests. A plain field.
     * @member {Object|null} manager=null
     */
    manager = null
    /**
     * The plane's fleet surface, in plane mode only — an injected collaborator exposing
     * `defineAgent(definition)` (`createPlaneFleetClient`). Wired by the plane-mode boot entry; then a
     * seat is defined on the plane first and this host applies the plane's answer. Null in in-process
     * mode, which stays exactly as it was. A plain field like `registry`.
     * @member {Object|null} planeFleet=null
     */
    planeFleet = null
    /**
     * Boot-identity **read-observe** source — an injected collaborator exposing `produceBootIdentityFact()`
     * (the orchestrator's `BootIdentityHealthService`). READ-OBSERVE ONLY: the fact it returns is advisory,
     * never a lifecycle-write / restart command — the R3 read-observe ÷ lifecycle-write seam. A plain injectable
     * field like `registry` / `manager` (no static default — the orchestrator wires the live instance); unwired
     * → an advisory-empty fact, never fabricated liveness.
     * @member {Object|null} bootIdentitySource=null
     */
    bootIdentitySource = null
    /**
     * Deployment-state **read-observe** source — an injected collaborator exposing `produceDeploymentState()`
     * that returns the bounded, redacted projection of the orchestrator's deployment-state snapshot
     * (`projectDeploymentStateForFleet`: per-service status / memory pressure / restart churn /
     * classification / diagnosis, optional observed MC/KB `runtimeRevision`, the backup phase,
     * the starvation posture — never `resolvedConfig`,
     * `inspect`, logs or paths). Absence of the advisory runtimeRevision key (or null behindBy)
     * means no measured skew, never current. A plain injectable field like `bootIdentitySource` (no static default — the
     * fleet-server boot wires the file reader from the resolved leaves); unwired → an honest `unavailable`
     * projection with a named reason, never a fabricated plane. OBSERVE-ONLY: no actuator rides it.
     * @member {Object|null} deploymentStateSource=null
     */
    deploymentStateSource = null
    /**
     * Activity-feed **read-observe** source — an injected collaborator exposing
     * `readActivitySnapshot(params)` that returns the bounded `{capability, events}` cockpit activity
     * snapshot (the composed A2A + PR/lane adapters). The mailbox / PR read paths — and with them the
     * identity binding + read permissions — stay owned by the wiring, per the adapters' DI contract
     * (they consume an injected `listMessages`, never import the singleton). A plain injectable field
     * like `bootIdentitySource` (no static default — the orchestrator wires the live source); unwired
     * → an honest source-not-wired snapshot, never fabricated activity.
     * @member {Object|null} activitySource=null
     */
    activitySource = null
    /**
     * Viewer-bound catch-up source — an injected collaborator exposing the independent
     * `readHistory(params)` and runtime-only `markCaughtUp(params)` capabilities. The source resolves
     * the viewer from authenticated request context at each call; this bridge carries no viewer field
     * and owns neither history synthesis nor temporal state.
     * @member {Object|null} historySource=null
     */
    historySource = null
    /**
     * Viewer-bound memories source — an injected collaborator exposing `readMemories(params)`:
     * one page of an explicit target agent's session summaries through the single registered
     * `get_all_summaries` operation (the deployment's settled team-visible cross-author read).
     * The source resolves the viewer from authenticated request context at each call and sends
     * only the target and paging on the operation call — no viewer claim, no projection axis;
     * this bridge carries no viewer field and never simulates sharing policy.
     * @member {Object|null} memoriesSource=null
     */
    memoriesSource = null
    /**
     * Viewer-bound recent-turns source — an injected collaborator exposing `readRecentTurns(params)`:
     * one page of an explicit target seat's newest public turn summaries through the single
     * registered `query_recent_turns` operation, with the plane's own sharing verdict. Same DI
     * contract as {@link #memoriesSource}: this bridge carries no viewer field and never simulates
     * sharing policy.
     * @member {Object|null} recentTurnsSource=null
     */
    recentTurnsSource = null
    /**
     * Host-local memory-candidates source — an injected collaborator exposing
     * `readMemoryCandidates({agent, instanceRoot}?)`: the existing agents' memory folders a seat could import, read
     * where the seats live. Only an entrypoint on that host wires it; a service elsewhere stays
     * unwired and says so.
     * @member {Object|null} memoryCandidatesSource=null
     */
    memoryCandidatesSource = null
    /**
     * Optional injected transcript reader exposing `readTranscript(params)` and `listTranscripts(params)`.
     * When null, {@link #readTranscript} and {@link #listTranscripts} read directly from the host's
     * seat transcript folder (`<agentsRoot>/<agentId>/transcripts`).
     * @member {Object|null} transcriptSource=null
     */
    transcriptSource = null
    /**
     * The operator presence this process last wrote to the host record, so a roster read that agrees with it
     * writes nothing. `null` until the first write, so a fresh process mirrors its first reading.
     * @member {Object|null} lastOperatorPresenceRecord=null
     * @protected
     */
    lastOperatorPresenceRecord = null
    /**
     * How many presence writes this process has completed. A roster read during which this count moved publishes
     * nothing, because the plane may have answered it before the write: an older reading never replaces a newer one.
     * @member {Number} operatorPresenceWrites=0
     * @protected
     */
    operatorPresenceWrites = 0
    /**
     * Viewer-bound wake-routes source — an injected collaborator exposing `readWakeRoutes(params)`:
     * the DECOMPOSED per-seat wake-path envelope (subscription, arming, delivery lane, last
     * terminal failure, presence), every axis answering as itself under the fail-honest contract.
     * The source resolves the viewer from authenticated request context at each call; this bridge
     * carries no viewer field and never fuses axes.
     * @member {Object|null} wakeRoutesSource=null
     */
    wakeRoutesSource = null
    /**
     * Viewer-bound tasks source — an injected collaborator exposing `readTasks(params)`: WHAT the
     * deployment is doing as three sections of provenance-labeled rows (running, queued / next,
     * recently completed), reduced server-side from the existing truth verbs — the deployment-state
     * snapshot, the REM pipeline state, and the Knowledge Base ingestion progress where this
     * process can reach it. Every axis answers as itself; nothing is scheduled or progressed here.
     * @member {Object|null} tasksSource=null
     */
    tasksSource = null
    /**
     * Open-work source — an injected collaborator exposing `readOpenWork(params)`: each seat's open
     * pull requests and requested reviews as the open-work producer last observed them, under the
     * producer's own freshness. Same DI contract as {@link #tasksSource}.
     * @member {Object|null} openWorkSource=null
     */
    openWorkSource = null
    /**
     * Golden Path source — an injected collaborator exposing `readGoldenPath(params)`: the computed
     * route the synthesizer wrote, passed through under the producer's own status and freshness,
     * beside the corpus-projection admission (current / last known good / withheld) and the REM
     * pipeline counts. Same DI contract as {@link #tasksSource}; unwired → an honest
     * `unavailable` envelope, never a fabricated route.
     * @member {Object|null} goldenPathSource=null
     */
    goldenPathSource = null

    /**
     * @summary The graph-scene source: the whole graph the viewer may see, with the Golden Path route
     * as its overlay, wired like `goldenPathSource` (no static default — the orchestrator wires the live
     * source); unwired, `fleetGraphScene` answers `unavailable` rather than an empty graph.
     * @member {Object|null} graphSceneSource=null
     */
    graphSceneSource = null
    /**
     * Per-agent mailbox-mirror **read-observe** source — an injected collaborator exposing
     * `readMailboxMirror({subjectAgentId, limit, offset})` that returns the S1 mirror snapshot
     * (`{capability, admission, rows, page}`). Same DI contract as {@link #activitySource}: the
     * wiring owns the identity binding and read permissions, so the source is what holds
     * `resolveBoundIdentity` + the viewer-bound `listMessages` — this bridge never imports
     * MailboxService and never authors an admission fact. Production wiring lives in the launch
     * entry (`devFleetServer`), resolving the bound viewer from the request context the
     * authenticated ingress stamped — per request, never cached. Unwired → an honest source-not-wired
     * snapshot whose admission is `unavailable`, never an empty inbox: "no mail" and "no mailbox
     * feed" are different claims and only the producer may make the first.
     * @member {Object|null} mailboxMirrorSource=null
     */
    mailboxMirrorSource = null
    /**
     * Viewer-identity bootstrap seam — an injected collaborator exposing `resolveViewerIdentity()`
     * returning the SERVER-stamped viewer from the authenticated request context (the launch entry
     * wires it to the same per-request binding the mirror source reads; never cached, never a
     * caller claim). Exists because the mirror's explicit-subject contract is deliberate while
     * `admission.viewerIdentity` only arrives IN a read result — circular for the FIRST own-inbox
     * read; whoami is the bootstrap leg. Unwired → an honest source-not-wired refusal.
     * @member {Object|null} viewerIdentitySource=null
     */
    viewerIdentitySource = null
    /**
     * Operator-compose **WRITE** seam — an injected collaborator exposing `addMessage(payload)`
     * (the MailboxService primitive, bound by the launch entry — never imported here). The FIRST
     * write seam on this bridge: unlike the read-observe sources above it persists a mailbox
     * message, but it carries NO identity — `addMessage` resolves the author and its server-stamped
     * principal class from the ambient request context the authenticated ingress bound, so the
     * writer moves payload, never sender. Same DI contract as {@link #activitySource} (no static
     * default; the launch entry wires the live writer); unwired → `composeOperatorMessage` answers
     * an honest `not-wired` refusal, never a fabricated acceptance.
     *
     * Named for its first verb, the seam also carries the operator's own-inbox primitives:
     * `getMessage`, `markRead`, `transitionTask` and `observeMessages` (the open questions' list, which
     * never records `seenAt`), each optional and each acting under the same request identity. A missing
     * one leaves only its verb `not-wired`.
     * @member {Object|null} composeWriter=null
     */
    composeWriter = null
    /**
     * Outbound social publish executor seam — an injected collaborator exposing `publish`,
     * `readMetrics`, and `reply`, or resolved on demand over {@link #composeWriter} and the
     * registry's `<userData>/brain/fleet` custody root.
     * @member {Object|null} publishExecutor=null
     */
    publishExecutor = null
    /**
     * Per-`(peer, channel)` outbound publish switch store seam — an injected collaborator exposing
     * `readPeerSwitches`, `setSwitch`, and `getSwitchState`, or resolved on demand over the
     * registry's `<userData>/brain/fleet` custody root.
     * @member {Object|null} publishSwitchStore=null
     */
    publishSwitchStore = null

    /**
     * Identity-display resolver seam — maps a fleet agent onto its plane-sourced display facts
     * (`{family, engineTag}`) for the {@link #fleetRoster} assembler join. Defaults (via
     * {@link getIdentityResolver}) to `resolveIdentityDisplay`; inject a stub in tests.
     * @member {Function|null} identityResolver=null
     */
    identityResolver = null
    /**
     * Qualified admitted-family snapshot reader wired at server boot (`() => Promise<source> | source`).
     * Consumed by {@link getPublishExecutor} to construct a coherent per-evaluation `resolveIdentityFamily`
     * resolver without static-roster or flat-field fallbacks.
     * @member {Function|null} publishFamilySource=null
     */
    publishFamilySource = null
    /**
     * ACP permission-queue collaborator seam. Defaults to the `PermissionService` singleton; inject
     * a test instance to isolate queue state and disk storage.
     * @member {Object|null} permissionService=null
     */
    permissionService = null
    /**
     * Remote-tenant collaborator seam. Defaults (via {@link getTenantService}) to the
     * `FleetTenantService` singleton; inject a stub in tests. A plain field, mirroring `registry` /
     * `manager`.
     * @member {Object|null} tenantService=null
     */
    tenantService = null
    /**
     * Option D tenant-roster seat-family service (`createTenantRosterSeatFamilyService`), wired on
     * composed Fleet when `auth.tenantFamilyRosterPath` is configured (`readSeatFamilyDetail`,
     * `confirmSeatFamily`, `correctSeatFamily`). Null answers fail-closed unavailable while still
     * validating caller inputs and rejecting forged provenance or missing admission.
     * @member {Object|null} manualFamilyActHandler=null
     */
    manualFamilyActHandler = null
    /**
     * Host-edge LM Studio model-lane service (`createModelLaneService`), wired on host Fleet
     * servers to serve `getModelLaneState` and `setModelLaneState`. Null answers `not-applicable`
     * on reads and enforces operator admission before answering `not-applicable` on writes.
     * @member {Object|null} modelLaneService=null
     */
    modelLaneService = null

    /**
     * @returns {Object} the registry collaborator (injected stub or the default singleton).
     * @protected
     */
    getRegistry() {
        return this.registry || FleetRegistryService;
    }

    /**
     * @returns {Function} the identity-display resolver (injected stub or the module default).
     * @protected
     */
    getIdentityResolver() {
        return this.identityResolver || resolveIdentityDisplay;
    }

    /**
     * @returns {Object} the lifecycle collaborator (injected stub or the default singleton).
     * @protected
     */
    getManager() {
        return this.manager || FleetManager;
    }

    /**
     * @returns {Object} the remote-tenant collaborator (injected stub or the default singleton).
     * @protected
     */
    getTenantService() {
        return this.tenantService || FleetTenantService;
    }

    /**
     * @returns {Object|null} the outbound publish switch store (injected or bound to custodyDir).
     * @protected
     */
    getPublishSwitchStore() {
        if (this.publishSwitchStore) return this.publishSwitchStore;

        const custodyDir = getCustodyDir(this);

        if (!isNonEmptyString(custodyDir)) return null;

        return memoizeWithDeps(
            this, '_defaultPublishSwitchStore', '_defaultPublishSwitchStoreDeps', [custodyDir],
            () => createPublishSwitchStore({custodyDir})
        )
    }

    /**
     * @summary Builds a coherent admitted-family resolver for outbound content publication checks.
     * Fails closed when no qualified {@link #publishFamilySource} has been wired.
     * @returns {Function}
     * @protected
     */
    getPublishIdentityFamilyResolver() {
        return createAdmittedPublishFamilyResolver({
            readFamilySource: typeof this.publishFamilySource === 'function'
                ? this.publishFamilySource
                : () => ({state: 'unavailable', code: 'family-source-uninitialized'})
        })
    }

    /**
     * @returns {Object|null} the outbound social publish executor (injected or bound to composeWriter + custodyDir + admitted family resolver).
     * @protected
     */
    getPublishExecutor() {
        if (this.publishExecutor) return this.publishExecutor;

        const writer = this.composeWriter;

        if (typeof writer?.getMessage !== 'function' || typeof writer?.transitionPublishState !== 'function') {
            return null
        }

        const custodyDir  = getCustodyDir(this),
              switchStore = this.getPublishSwitchStore();

        return memoizeWithDeps(
            this, '_defaultPublishExecutor', '_defaultPublishExecutorDeps',
            [writer, custodyDir, switchStore, this.publishFamilySource],
            () => createPublishExecutor({
                mailbox              : writer,
                custodyDir,
                switchStore,
                resolveIdentityFamily: this.getPublishIdentityFamilyResolver()
            })
        )
    }

    // ---- capability allowlist (the ONLY pane-reachable operations) ----------

    /**
     * @summary Create an agent. Existing ids reject so established residents can change only through
     * scoped update authorities. The `credential` (PAT) every agent holds is stored encrypted
     * Node-side and is **never** echoed back — the return is the public definition.
     * @param {Object}  definition
     * @param {String}  definition.githubUsername    The agent's GitHub username (required).
     * @param {String}  definition.harnessType       A supported harness type (required).
     * @param {String}  definition.credential        The GitHub PAT (required) — stored encrypted, never returned.
     * @param {String} [definition.id]               Stable id; defaults to `githubUsername`.
     * @param {Object} [definition.metadata]         Free-form non-secret metadata.
     * @param {String} [definition.modelProvider]    The agent's model-provider login; resolves via the AiConfig SSOT leaf when omitted.
     * @param {Object|null} [definition.mcpServers]   Complete sparse MCP overrides; omitted/null follows live defaults, exactly like configureAgent.
     * @param {Object|null} [definition.mcpTarget] Resident services or one connected tenant id.
     * @param {String} [definition.gitName]  The name the seat's commits carry, declared with `gitEmail`.
     * @param {String} [definition.gitEmail] The email the seat's commits carry, declared with `gitName`.
     * @param {Object|null} [admission=null] The dispatcher's admission, `{ownerPrincipal}`, from the request
     *     context and never from `definition`: the new seat's operator. Unused in plane mode, where the
     *     plane records the operator from its own admission.
     * @returns {Object|Promise<Object>} The public agent definition (no credential), or a controlled
     *     `{status:'rejected', reason}` outcome for FleetRegistryService validation failures. In plane mode
     *     a Promise of the same, or `{status:'unavailable', reason}` when the plane does not answer.
     */
    defineAgent(definition, admission=null) {
        return this.planeFleet ? this.defineAgentOnPlane(definition) : this.defineAgentHere(definition, admission)
    }

    /**
     * @summary Plane mode's define: the plane defines the seat and records its operator first, then this
     * host applies the plane's accepted definition as its actuation copy, claiming no operator of its own.
     * The copy takes the plane's canonical declaration, defaults included, and keeps only what this host
     * owns: the PAT it starts the seat with and who launches it here. A local id clash, a refusal, an
     * unreachable plane or an answer without the accepted definition writes nothing here; a failure to
     * apply after the plane accepted says the seat now exists on the plane.
     * @param {Object} definition The operator's definition, credential included.
     * @returns {Promise<Object>} The public agent definition, or `{status, reason}`.
     * @protected
     */
    async defineAgentOnPlane(definition) {
        const agentId = definition?.id || definition?.githubUsername;

        if (agentId && this.getRegistry().getAgent(agentId)) {
            return {status: 'rejected', reason: `id '${agentId}' is already defined on this host; use a scoped update operation.`}
        }

        const answer = await this.planeFleet.defineAgent(definition);

        if (answer.status !== 'defined') return answer;

        const accepted = answer.definition;

        if (accepted?.id !== agentId) {
            return {status: 'rejected', reason: `the plane answered no accepted definition for '${agentId}', so this host applied nothing`}
        }

        const local = pickKeys(accepted, PLANE_DECLARATION_FIELDS, (_, key) => Object.hasOwn(accepted, key));

        local.credential = definition.credential;

        if (definition.launchOwner !== undefined) local.launchOwner = definition.launchOwner;

        let applied;

        try {
            applied = this.defineAgentHere(local, null, accepted.bindingIncarnation ?? null)
        } catch {
            applied = {status: 'rejected', reason: 'an unexpected local failure'}
        }

        return applied?.status === 'rejected'
            ? {status: 'rejected', reason: `the plane defined '${agentId}', but this host could not apply it: ${applied.reason}`}
            : applied
    }

    /**
     * @summary The in-process define, and plane mode's local apply: tenant-target validation, then the
     * registry's create-only write.
     * @param {Object}      definition See {@link #defineAgent}.
     * @param {Object|null} admission  See {@link #defineAgent}.
     * @param {String|null} [planeBindingIncarnation=null] The accepted plane incarnation on a mirrored define.
     * @returns {Object} The public agent definition, or `{status:'rejected', reason}`.
     * @protected
     */
    defineAgentHere(definition, admission, planeBindingIncarnation=null) {
        try {
            const registry        = this.getRegistry(),
                  target          = definition?.mcpTarget,
                  selectingTenant = isTenantMcpTarget(target),
                  agentId         = definition?.id || definition?.githubUsername,
                  existing        = selectingTenant && agentId ? registry.getAgent(agentId) : null,
                  rejected        = selectingTenant && !existing && this.rejectUnavailableMcpTarget(target);

            if (rejected) return rejected;

            return registry.defineAgent(definition, admission ?? {}, planeBindingIncarnation)
        } catch (error) {
            return rethrowUnlessRejection(error, 'FleetRegistryService.defineAgent')
        }
    }

    /**
     * @summary Connect a remote Agent-OS tenant (tenant URL + provider bearer) — the design-partner entry: the
     * cockpit points at a HOSTED tenant instead of standing up the local stack. Delegates to
     * `FleetTenantService.connectTenant`; the credential is stored encrypted Node-side and is
     * **never** echoed back — the return is the public descriptor (`{id, endpoint, status,
     * deploymentClass, connectedAt}`) or a controlled `{status: 'rejected', reason}` outcome. The
     * same secret-omission boundary {@link #defineAgent} enforces for repository credentials.
     * @param {Object} params `{tenantUrl, credential}`
     * @returns {Promise<Object>} the public tenant descriptor, or `{status: 'rejected', reason}`.
     */
    connectTenant(params) {
        return this.getTenantService().connectTenant(params);
    }

    /**
     * @summary The connected remote tenants — public descriptors only, never a credential: the
     * read half of the remote-tenant surface, riding the same read-observe wire class as
     * {@link #fleetRoster}.
     * @returns {Object[]}
     */
    listTenants() {
        return this.getTenantService().listTenants();
    }

    /**
     * @summary Configure an existing agent through one serializable curated intent. Validation
     * failures become an explicit domain outcome the Accounts card may render; unexpected service
     * failures still throw and are sanitized by dispatchFleetRequest. A memory consent and a compact window are
     * decided in the seat's home queue ({@link Neo.ai.services.fleet.FleetManager#withSeatHome}), after any Start
     * already holding it, because a Start decides from, and writes, the definition it read before it launched.
     * @param {Object} intent `{id, harnessType?, mcpServers?, mcpTarget?, gitName?, gitEmail?, model?, reasoningEffort?, compactWindow?, memoryImport?}`
     * @returns {Promise<{status: 'accepted', agent: Object, pending?: String}|{status: 'rejected', reason: String, code?: String}>}
     *     `code` is `'FLEET_SEAT_MEMORY_IMPORT_CLOSED'` when the memory choice is closed ({@link #rejectLateMemoryImport});
     *     `pending` says why a recorded compact window has not reached the seat's checkout
     *     ({@link module:ai/services/fleet/seatCompactWindow.configureCompactWindow}).
     */
    configureAgent(intent) {
        const queued = intent && (Object.hasOwn(intent, 'memoryImport') || Object.hasOwn(intent, 'compactWindow'));

        return queued && typeof intent.id === 'string' && intent.id
            ? this.getManager().withSeatHome(intent.id, () => this.applyConfiguration(intent))
            : this.applyConfiguration(intent)
    }

    /**
     * @summary The configuration itself, once its turn has come: the tenant and memory checks, the registry's
     * write, then a named compact window's way into the seat's checkout.
     * @param {Object} intent See {@link #configureAgent}.
     * @returns {Promise<{status: 'accepted', agent: Object, pending?: String}|{status: 'rejected', reason: String}>}
     * @protected
     */
    async applyConfiguration(intent) {
        try {
            const registry        = this.getRegistry(),
                  target          = intent && Object.hasOwn(intent, 'mcpTarget') ? intent.mcpTarget : null,
                  selectingTenant = isTenantMcpTarget(target),
                  existing        = selectingTenant ? registry.getAgent(intent?.id) : null,
                  unchanged       = selectingTenant && existing?.mcpTarget?.kind === 'tenant' && existing.mcpTarget.tenantId === target.tenantId,
                  rejected        = existing && !unchanged && this.rejectUnavailableMcpTarget(target);

            if (rejected) return rejected;

            const late = await this.rejectLateMemoryImport(intent);

            if (late) return late;

            const configured = await configureCompactWindow({registry, intent, getManagedRoot: () => this.getManager().getManagedRoot()});

            return configured.agent
                ? {status: 'accepted', ...configured}
                : {status: 'rejected', reason: `Unknown agent '${intent?.id ?? ''}'.`}
        } catch (error) {
            return rethrowUnlessRejection(error, 'FleetRegistryService.configureAgent')
        }
    }

    /**
     * @summary Reject a NEW tenant target selection unless the Brain tenant authority can resolve it
     * as connected. Registry persistence remains provider-neutral; this Body→Brain boundary prevents
     * a stale/direct wire intent from bypassing the card's inert-target affordance. An unchanged
     * already-persisted selection is deliberately handled by its normal start-time readiness gate.
     * @param {Object|null} target
     * @returns {Object|null} Controlled rejection or `null`.
     * @protected
     */
    rejectUnavailableMcpTarget(target) {
        if (!isTenantMcpTarget(target) || this.getTenantService().resolveMcpResources(target.tenantId)) {
            return null
        }

        return {status: 'rejected', reason: `MCP tenant '${target.tenantId}' is unavailable.`}
    }

    /**
     * @summary Reject a memory consent for a seat that runs or already holds its memory. The consent is
     * chosen before the first Start, at definition or here; from then on the memory is the seat's own, and
     * an import would copy over what it has written. An unknown id passes on, for the registry to answer.
     * Both refusals carry `code: 'FLEET_SEAT_MEMORY_IMPORT_CLOSED'`: the choice is closed for good, while
     * any other rejection of the same call can be corrected and sent again.
     * @param {Object} intent
     * @returns {Promise<Object|null>} Controlled rejection or `null`.
     * @protected
     */
    async rejectLateMemoryImport(intent) {
        const agent = intent && Object.hasOwn(intent, 'memoryImport') ? this.getRegistry().getAgent(intent.id) : null;

        if (!agent) return null;

        const lifecycle = this.getManager().getLifecycleService(),
              state     = lifecycle.isRunning(agent.id) ? 'is running'
                  : await seatHoldsMemory({agent, instanceRoot: lifecycle.getInstanceRoot()}) ? 'already holds its memory'
                  : null;

        return state && {
            status: 'rejected',
            code  : 'FLEET_SEAT_MEMORY_IMPORT_CLOSED',
            reason: `A seat's memory import is chosen before its first Start, and '${agent.id}' ${state}.`
        }
    }

    /**
     * @summary List all agent definitions (no credentials) — the roster the pane renders.
     * @returns {Object[]}
     */
    listAgents() {
        return this.getRegistry().listAgents();
    }

    /**
     * @summary Get a single agent definition (no credential bytes) enriched with `planeCredential`
     * (`'none' | 'same-as-forge' | 'distinct' | 'unreadable'`) at the bound-plane endpoint shared with
     * `FleetManager#replaceSeatCredential` (`scope: 'forge-and-bound-plane'`), informing the operator which
     * bindings a credential replacement may touch without ever selecting a scope or exposing secret material.
     * Returns `null` when `id` is unknown.
     * @param {String} id
     * @returns {Object|null}
     */
    getAgent(id) {
        const registry = this.getRegistry(),
              agent    = registry.getAgent(id);

        if (!agent) return null;

        const manager       = this.getManager(),
              planeEndpoint = typeof manager?.boundPlaneEndpointFor === 'function'
                  ? manager.boundPlaneEndpointFor(agent)
                  : resolveBoundPlaneEndpoint(agent, manager?.planeBase ?? null);

        let planeCredential = 'none';

        if (planeEndpoint) {
            const tenantService = this.getTenantService(),
                  planeRead     = typeof tenantService?.inspectBoundSeatPlaneCredential === 'function'
                      ? tenantService.inspectBoundSeatPlaneCredential({planeBase: planeEndpoint, agentId: id})
                      : null,
                  forgeRead     = typeof registry.readCredentialStrict === 'function'
                      ? registry.readCredentialStrict(id)
                      : null;

            planeCredential = !planeRead || !forgeRead || planeRead.state === 'unreadable' || forgeRead.state === 'unreadable'
                ? 'unreadable'
                : planeRead.state === 'none'
                    ? 'none'
                    : forgeRead.credential && timingSafeEqualStrings(planeRead.credential, forgeRead.credential)
                        ? 'same-as-forge'
                        : 'distinct'
        }

        return {...agent, planeCredential}
    }

    /**
     * @summary Start a defined agent — provision its repo under the resolved managed root, then spawn
     * its harness inside that checkout. The PAT is resolved + injected Node-side; it never crosses to
     * the pane. Fail-closed on a provisioning failure (the harness is not spawned); a refusal the start
     * path words answers as data, so the operator reads its reason.
     * @param {String|Object} request Registry id, `{agentId, trialGenerationId}` to try a waiting
     * Antigravity build on a stopped seat (an already-running seat returns its running status without
     * starting a trial; use {@link restartAgent} to trial a waiting build on a running seat), or
     * `{agentId, expectedStartedAt, activateNativeWake: true}` when the operator selected native wake
     * setup for this seat.
     * @returns {Promise<Object>} The lifecycle status and wake result, or a typed refusal (including
     * `code: 'generation-not-waiting'` when `trialGenerationId` is proven, rejected, or gone).
     */
    startAgent(request) {
        return dispatchStartRequest(this, 'startAgent', parseStartAgentWireRequest, request)
    }

    /**
     * @summary Stop a running agent's harness process (`SIGTERM`, then `SIGKILL` after the timeout).
     * @param {String} id Registry agent id.
     * @returns {Promise<Object>} `{success, id, state}`.
     */
    stopAgent(id) {
        return this.getManager().stopAgent(id);
    }

    /**
     * @summary Skip a starting agent's dependency install: the interrupted checkouts read `skipped`, and the
     * Start launches. A Stop still cancels it.
     * @param {String} id Registry agent id.
     * @returns {{id: String, skippedStarts: Number}} how many pending Starts the Skip reached.
     */
    skipAgentDependencies(id) {
        return this.getManager().skipAgentDependencies(id);
    }

    /**
     * @summary Restart a running agent through the provisioned path (repo re-ensured, harness runs in
     * ITS checkout). Restarting a non-running agent is just a provisioned start, with its refusals.
     * @param {String|Object} request Registry id, or `{agentId, expectedRuntimeGeneration?, trialGenerationId?}`
     * for an exact installed-runtime choice and/or an explicit waiting Antigravity build trial.
     * @returns {Promise<Object>} the agent's lifecycle status, or `{status: 'rejected', reason, code?}`
     * (including `code: 'generation-not-waiting'` when `trialGenerationId` is proven, rejected, or gone).
     */
    restartAgent(request) {
        return dispatchStartRequest(this, 'restartAgent', parseRestartAgentWireRequest, request)
    }

    /**
     * @summary Remove an agent from the fleet — stop its process, then deregister its definition +
     * stored PAT. Deliberately non-destructive to the on-disk checkout (its checkout-path-keyed
     * auto-memory is reconciled by a separate Memory-Core policy, not orphaned here).
     * @param {String} id Registry agent id.
     * @returns {Promise<Object>} `{success, id}` (`success` ⇒ the agent existed and was deregistered).
     */
    removeAgent(id) {
        return this.getManager().removeAgent(id);
    }

    /**
     * @summary Set an agent's working-repo coordinates (`metadata.repo = {cloneUrl, repoSlug}`) on its
     * definition (fleet authority — the FM owns the registry, as with `defineAgent`). Functional
     * end-to-end: the provisioner already honors `metadata.repo`, so the next start launches the agent in
     * the set repo. A single-`params` payload, so it is pane-reachable over the wire. Non-destructive to
     * the existing on-disk checkout.
     * A refusal (a malformed slug, a clone URL that is not a remote naming it) is a domain outcome, as
     * in {@link #configureAgent}.
     * @param {Object} payload `{id, cloneUrl?, repoSlug?}` — the agent id + working-repo coordinates.
     * @returns {{status: 'accepted', agent: Object}|{status: 'rejected', reason: String}}
     */
    setRepo(payload) {
        return definitionOutcome(() => this.getManager().setRepo(payload), payload?.id, 'FleetManager.setRepo')
    }

    /**
     * @summary Set an agent's other repositories (`metadata.repos`, beside the working one) on its
     * definition, with the same fleet authority as `setRepo`. The next provisioned start clones each one
     * beside the working checkout. A single-`params` payload, so it is pane-reachable over the wire.
     * A refusal (an invalid entry, a duplicate, the working repository, a seat without one) is a
     * domain outcome, as in {@link #setRepo}.
     * @param {Object} payload `{id, repos}`: the agent id and `[{repoSlug, cloneUrl?}]`.
     * @returns {{status: 'accepted', agent: Object}|{status: 'rejected', reason: String}}
     */
    setRepos(payload) {
        return definitionOutcome(() => this.getManager().setRepos(payload), payload?.id, 'FleetManager.setRepos')
    }

    /**
     * @summary Prepares the registered additional repositories for the current live launch.
     * @param {Object} payload `{id}`; paths and credentials remain owned by the manager.
     * @returns {Promise<Object|null>} The manager's finite preparation outcome and per-repository rows.
     */
    prepareRepos(payload) {
        return this.getManager().prepareRepos(payload)
    }

    /**
     * @summary Remove an unlisted checkout only through the manager's retained-work guard.
     * @param {Object} payload `{id, repoSlug}`; no caller-selected path or force option.
     * @returns {Promise<Object|null>} Removal result or the operator-facing refusal.
     */
    removeRepoCheckout(payload) {
        return this.getManager().removeRepoCheckout(payload)
    }

    /**
     * @summary Set an agent's profile-avatar reference (`metadata.avatarUrl`) on its definition (fleet
     * authority — the FM owns the registry, as with `defineAgent`). A single-`params` payload, so it is
     * pane-reachable over the wire. Non-destructive to other metadata.
     * @param {Object} payload `{id, avatarUrl?}` — the agent id + avatar reference.
     * @returns {Object|null} the updated public definition, or `null` if the agent doesn't exist.
     */
    setAvatar(payload) {
        return this.getManager().setAvatar(payload);
    }

    /**
     * @summary Store a seat's own credential for the plane this fleet serves. A credential-bearing verb,
     * like {@link #connectTenant}: the trusted launcher supplies the credential, it is stored encrypted
     * Node-side once the plane proves it is the seat, and it is never echoed back.
     * @param {Object} payload `{id, credential}`.
     * @returns {Promise<Object>} `{status: 'stored', endpoint, agentId}` or `{status: 'rejected', reason}`.
     */
    setPlaneCredential(payload) {
        return this.getManager().setPlaneCredential(payload);
    }

    /**
     * @summary Replace a stopped seat's rejected or rotated token coherently across its selected bindings
     * (`scope: 'forge'` or `'forge-and-bound-plane'`). A credential-bearing verb, like {@link #setPlaneCredential}:
     * the trusted launcher supplies the credential, every selected use is proved before the first store write,
     * and the returned receipt carries zero secret material.
     * @param {Object} payload `{id, credential, scope}`.
     * @returns {Promise<Object>}
     */
    replaceSeatCredential(payload) {
        return this.getManager().replaceSeatCredential(payload);
    }

    /**
     * @summary Make this fleet a seat's only launcher, so the cockpit can start it the first time (fleet
     * authority, the operator's recorded act). A single-`params` payload, pane-reachable over the wire.
     * @param {Object} payload `{id}` — the agent id.
     * @returns {Object|null} the updated public definition, or `null` if the agent doesn't exist.
     */
    adoptAgent(payload) {
        return this.getManager().adoptAgent(payload);
    }

    /**
     * @summary Hand a seat back to a harness the fleet does not start (the reverse of {@link adoptAgent}).
     * @param {Object} payload `{id}` — the agent id.
     * @returns {Object|null} the updated public definition, or `null` if the agent doesn't exist.
     */
    releaseAgent(payload) {
        return this.getManager().releaseAgent(payload);
    }

    /**
     * @summary The *observe* half of the MVP loop: the per-agent repo-provisioning state across the
     * whole fleet, at the resolved managed root. Read-only.
     * @returns {Object[]} one status entry per registered agent.
     */
    fleetStatus() {
        return this.getManager().fleetRepoStatus();
    }

    /**
     * @summary The live-process half of the *observe* MVP loop: per-agent process-runtime state across
     * the whole fleet (running / stopped), complementing {@link #fleetStatus}'s repo view.
     * Read-only; carries no secret (the lifecycle status holds none). Richer idle / wedged / rate-limited
     * states are a watchdog-gated follow-up — this returns what the lifecycle records observe, never
     * an invented state.
     * @returns {Object[]} one `{agentId, state, running, confidence, source}` entry per registered agent.
     */
    fleetRuntimeStatus() {
        return this.getManager().fleetRuntimeStatus();
    }

    /**
     * @summary READ-OBSERVE: the Git identity a seat's commits would carry, from the same derivation its Start runs.
     * Add reads it right after a define, so a seat whose forge account offers no usable email is asked for a
     * declaration before its first Start. Never a refusal: a read that fails answers `unknown`.
     * @param {Object} params `{id}`
     * @returns {Promise<Object>} `{state: 'declared'|'derived'|'missing'|'unknown', source?, name?, email?, reason?}`.
     */
    fleetSeatGitIdentity(params) {
        return this.getManager().fleetSeatGitIdentity(params);
    }

    /**
     * @summary LIFECYCLE-WRITE: the models and reasoning efforts a seat's harness offers to declare, which
     * Configuration offers. Classed with the writes because, for a stopped Codex seat, the read starts the harness's
     * app-server in the seat's home, which writes its own state there. Never a refusal: a read that fails answers its
     * state and reason.
     * @param {Object} params `{id}`
     * @returns {Promise<Object>} `{state, models, efforts?, reason, observedAt?}`.
     */
    fleetSeatModelCatalog(params) {
        return this.getManager().fleetSeatModelCatalog(params);
    }

    /**
     * @summary READ-OBSERVE: the advisory boot-identity fact of this Agent-OS process. Rides the authenticated
     * `registryBridge` as a **read** verb — it carries NO lifecycle-write / restart authority (the R3
     * read-observe ÷ lifecycle-write seam). An unwired {@link #bootIdentitySource} yields an advisory-`unknown`
     * fact, never a fabricated liveness.
     * @returns {Promise<Object>|Object} `{fact, classification, advisory:true, reason}` — advisory, no command.
     */
    getBootIdentity() {
        return this.bootIdentitySource
            ? this.bootIdentitySource.produceBootIdentityFact()
            : {fact: null, classification: 'unknown', advisory: true, reason: 'no-boot-identity-source'};
    }

    /**
     * @summary READ-OBSERVE: the bounded, redacted projection of the orchestrator's deployment-state
     * snapshot — the plane cards' truth for the connected instance. Rides the authenticated
     * `registryBridge` as a **read** verb; it carries NO lifecycle-write / restart authority (the R3
     * read-observe ÷ lifecycle-write seam) and declares itself observe-only: nothing here can act on a
     * plane. Accepts no params — a supplied object is ignored, never validated into an attack surface.
     * An unwired {@link #deploymentStateSource} yields an honest `unavailable` projection with a named
     * reason and no services, mirroring {@link #getBootIdentity}'s advisory-empty degrade.
     * @returns {Promise<Object>|Object} `{state, reason, generatedAt, ageMs, services, maintenance}` — the projection.
     */
    fleetDeploymentState() {
        return this.deploymentStateSource
            ? this.deploymentStateSource.produceDeploymentState()
            : {state: 'unavailable', reason: 'deployment-state-source-unwired', generatedAt: null, ageMs: null, services: [], maintenance: {backup: null, starvation: null}};
    }

    /**
     * @summary READ-OBSERVE: the bounded fleet activity snapshot (A2A + PR/lane) as cockpit events —
     * the real-time feed the FM cockpit's ActivityStream binds to. Rides the authenticated
     * `registryBridge` as a **read** verb; it carries NO lifecycle-write / restart authority (the R3
     * read-observe ÷ lifecycle-write seam). An unwired {@link #activitySource} yields an honest
     * source-not-wired snapshot (degraded capability + empty events), never fabricated activity —
     * mirroring {@link #getBootIdentity}'s advisory-empty degrade, so the cockpit renders a
     * "feed not wired" state rather than a silent freeze or invented traffic.
     * @param {Object} [params] Optional bounds forwarded to the source: `limit`, the A2A lane's page
     *     `offset`, and `slots`, the lanes to read (a history page asks `['a2a']`). Explicit `observer`
     *     uses the canonical non-stamping mailbox read; identity remains server-bound.
     * @returns {Promise<Object>|Object} `{capability, counts, events, a2a?}`. `a2a` carries canonical
     *     `observation` and `page` metadata plus a safe `continuation` through the A2A-only slot.
     */
    fleetActivity(params) {
        return this.activitySource
            ? this.activitySource.readActivitySnapshot(params)
            : {
                capability: createNotWiredCapability(FLEET_COCKPIT_SOURCES.activity, 'fleet activity source not wired'),
                events    : []
            };
    }

    /**
     * @summary READ-OBSERVE: invoke Memory + resolved-PR Bird Views for one viewer-bound catch-up
     * window. The source envelopes pass through under separate slots; an unwired entry is named as
     * unavailable rather than fabricated empty history.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetHistory(params = {}) {
        return delegateReadSource(this.historySource, 'readHistory', params, 'history', () => ({
            needsFirstUseWindow: false,
            partition          : params.partition || 'unified',
            viewerState        : {lastSeen: null, lastVisitAt: null},
            window             : null,
            sources            : null
        }))
    }

    /**
     * @summary READ-OBSERVE: read one page of an agent's session summaries for the authenticated
     * viewer. The source envelope passes through untouched; an unwired source is named as
     * unavailable rather than fabricated empty history.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetMemories(params = {}) {
        return delegateReadSource(this.memoriesSource, 'readMemories', params, 'memories',
            () => unavailablePagedRead('target', params.agentIdentity, {offset: params.offset ?? 0, limit: null}, 'sessions', {total: null}))
    }

    /**
     * @summary READ-OBSERVE: read one page of a session's turn-level memories for the
     * authenticated viewer — the memories drill-in, one level below the summaries read. The
     * source envelope passes through untouched; an unwired source is named as unavailable
     * rather than fabricated empty history.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetSessionMemories(params = {}) {
        return delegateReadSource(this.sessionMemoriesSource, 'readSessionMemories', params, 'session-memories',
            () => unavailablePagedRead('sessionId', params.sessionId, {offset: params.offset ?? 0, limit: null}, 'turns', {total: null}))
    }

    /**
     * @summary READ-OBSERVE: read one page of a seat's newest public turn summaries for the
     * authenticated viewer — the thought stream. The source envelope passes through untouched; an
     * unwired source is named as unavailable rather than fabricated as a silent seat.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetRecentTurns(params = {}) {
        return delegateReadSource(this.recentTurnsSource, 'readRecentTurns', params, 'recent-turns',
            () => unavailablePagedRead('target', params.agentIdentity, {limit: null, before: null}, 'turns', {nextCursor: null, memorySharing: null}))
    }

    /**
     * @summary READ-OBSERVE: the existing agents' memory an added seat could import — per candidate
     * its family, the `source` a `memoryImport` consent names, its name, note count and newest change,
     * never a file's contents. An empty list means the host holds none; an unwired source is named as
     * unavailable, never reported as an empty host. A selected seat adds its host-derived native source;
     * the producer must echo the validated scope so a legacy global answer cannot become scoped emptiness.
     * @param {Object} [params] Closed optional `{id}`; no id retains Add Agent's global discovery.
     * @returns {Promise<Object>|Object}
     */
    fleetMemoryCandidates(params = {}) {
        const unavailable = reason => ({capability: {state: 'unavailable', reason}, candidates: [], count: 0});

        if (!isPlainObject(params) || Object.keys(params).some(key => key !== 'id') ||
            (Object.hasOwn(params, 'id') && !isNonEmptyString(params.id))) {
            return unavailable('memory discovery accepts only an optional, non-empty seat id')
        }

        const source = this.memoryCandidatesSource;

        if (typeof source?.readMemoryCandidates !== 'function') {
            return unavailable('memory candidates are read on the host that holds the seats')
        }
        if (!Object.hasOwn(params, 'id')) return source.readMemoryCandidates();

        let agent, instanceRoot;

        try {
            const registry = this.getRegistry();
            agent = registry.getDefinition(params.id);
            if (!agent) return unavailable(`Unknown seat '${params.id}'.`);
            managedMemorySource({agent, instanceRoot: registry.getAgentsRoot()});
            instanceRoot = this.getManager().getLifecycleService().getInstanceRoot();
            managedMemorySource({agent, instanceRoot});
        } catch {
            return unavailable(`Seat '${params.id}' has no matching managed memory placement on this host.`)
        }

        return Promise.resolve().then(() => source.readMemoryCandidates({agent, instanceRoot})).then(result =>
            result?.scope?.kind === 'seat' && result.scope.id === agent.id
                ? result
                : unavailable('the host did not return memory discovery for the selected seat'),
            () => unavailable('the selected seat memory source could not be read on this host')
        )
    }

    /**
     * @summary READ-OBSERVE: read the decomposed per-seat wake-route snapshot for the authenticated
     * viewer — every axis of the wake path answering as itself, never fused. The source envelope
     * passes through untouched; an unwired source is named as unavailable rather than fabricated
     * as a silent fleet.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetWakeRoutes(params = {}) {
        return delegateReadSource(this.wakeRoutesSource, 'readWakeRoutes', params, 'wake-routes',
            () => ({viewer: null, count: 0, seats: []}))
    }

    /**
     * @summary READ-OBSERVE: read the deployment's task picture for the authenticated viewer —
     * running, queued / next, and recently completed rows, each provenance-labeled, every source
     * axis answering as itself. The source envelope passes through untouched; an unwired source is
     * named as unavailable rather than fabricated as an idle deployment.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetTasks(params = {}) {
        return delegateReadSource(this.tasksSource, 'readTasks', params, 'tasks', () => ({
            viewer : null,
            sources: {},
            running: [],
            queued : [],
            recent : [],
            counts : {running: 0, queued: 0, recent: 0}
        }))
    }

    /**
     * @summary READ-OBSERVE: each seat's open work as the open-work producer last observed it: the
     * pull requests it owns and the reviews requested of it. The source envelope passes through
     * untouched; an unwired source is named as unavailable, never as no open work. Beside it,
     * `questions` counts the viewer's open questions from the same read {@link fleetOwnQuestions}
     * lists, so the count and the list cannot disagree, and `questions.expired` counts the ones that
     * expired within the ask span from the read `fleetOwnQuestions({expired: true})` lists. Each question
     * read is bounded by `timeoutMs` so a slow plane degrades only `questions`, leaving `openWork` intact.
     * @param {Object} [params] `{seat}` narrows the answer to one seat.
     * @param {Object} [options={}]
     * @param {Number} [options.timeoutMs=AiConfig.fleet.rosterAxisTimeoutMs] Axis deadline for each question count read.
     * @param {Number} [options.maxAgeMs=AiConfig.fleet.questionsRetainedMaxAgeMs] Back-to-back freshness window for viewer-scoped question counts.
     * @param {Function} [options.now=Date.now] Clock seam for deterministic freshness checks.
     * @returns {Promise<Object>} the source envelope plus `questions: {state, count, reason, expired: {state, count, since, reason}}`.
     */
    async fleetOpenWork(params = {}, {
        timeoutMs = AiConfig.fleet.rosterAxisTimeoutMs,
        maxAgeMs  = AiConfig.fleet.questionsRetainedMaxAgeMs,
        now       = Date.now
    } = {}) {
        const [openWork, questions] = await Promise.all([
            typeof this.openWorkSource?.readOpenWork === 'function'
                ? this.openWorkSource.readOpenWork(params)
                : {state: 'unavailable', observedAt: null, coverage: 'unavailable', reason: 'fleet open-work source not wired', seats: {}},
            readRetainedQuestions(this, {timeoutMs, maxAgeMs, now})
        ]);

        return {...openWork, questions}
    }

    /**
     * @summary Clears retained `fleetOpenWork().questions` cache entries when push wakes or mailbox writes arrive.
     */
    invalidateQuestionsCache() {
        invalidateFleetQuestionsCache()
    }

    /**
     * @summary READ-OBSERVE: the operator's open questions, the viewer's own non-terminal A2A Tasks, highest
     * priority then oldest first, with their complete count. Read under the TRANSPORT-STAMPED request identity
     * through the operator-mailbox seam's observational read, which leaves every message unseen:
     * `MailboxService.listMessages` decides whose inbox it reads, and an archived but open Task still counts.
     * Rows are the mailbox mirror's body-free rows. With `expired: true` the read lists instead the questions
     * that expired unanswered within the Memory Core's ask span, newest expiry first, and adds `since`, the
     * window start the Memory Core applied.
     * @param {Object} [params] `{limit, offset, expired}`, the page bounded like the mailbox mirror's.
     * @returns {Promise<Object>} `{state: 'ok', reason: null, count, rows, page}` (plus `since` when expired), or
     *     `unavailable` with its reason, `count: null` and no rows.
     */
    fleetOwnQuestions(params = {}) {
        return readOwnQuestions(this.composeWriter, questionPage(params), params?.expired === true ? QUESTION_VIEWS.expired : QUESTION_VIEWS.open)
    }

    /**
     * @summary READ-OBSERVE: read the computed Golden Path for the authenticated viewer — the
     * synthesizer's route with its own status and freshness, the corpus-projection admission that
     * says whether it may be read as current, and the REM pipeline counts. The source envelope
     * passes through untouched; an unwired source is named as unavailable, never as an empty path.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetGoldenPath(params = {}) {
        return delegateReadSource(this.goldenPathSource, 'readGoldenPath', params, 'golden path',
            () => ({admission: null, route: null, rem: null, sources: {}}))
    }

    /**
     * @summary READ-OBSERVE: read the origin-qualified graph the authenticated viewer may see, whole,
     * with the Golden Path route as its overlay — the scene the cockpit's Observatory draws. The
     * scene always reports the budget it was read under and whether it is whole, because a viewer
     * that cannot tell a capped graph from a complete one renders a slice as though it were the
     * graph; a node the viewer may not see leaves with its edges and is NOT reported as truncation,
     * because a permission is not a budget. The same discipline covers the overlay: a route the
     * operation did not serve is named in `capability.reason` instead of arriving as an empty plan, and
     * the route's `admission` rides beside it untouched, because a withheld admission is the producer's
     * freshness and the pane's to render. The source envelope passes through untouched; an unwired
     * source is named as unavailable, never as an empty graph.
     * @param {Object} [params]
     * @returns {Promise<Object>|Object}
     */
    fleetGraphScene(params = {}) {
        return delegateReadSource(this.graphSceneSource, 'readGraphScene', params, 'graph scene',
            () => ({admission: null, scene: null, snapshotId: null, capturedAt: null}))
    }

    /**
     * @summary RUNTIME-WRITE: explicitly advance the authenticated viewer's process-lifetime
     * catch-up anchor through the exact latest rendered window end. This is not a graph/browser
     * write and carries no caller-supplied identity.
     * @param {Object} params `{windowEnd}`
     * @returns {Promise<Object>|Object}
     */
    markFleetCaughtUp(params = {}) {
        return delegateReadSource(this.historySource, 'markCaughtUp', params, 'history')
    }

    /**
     * @summary WRITE: compose one operator mailbox message — a DM to a named identity or an
     * `AGENT:*` broadcast — through the injected {@link #composeWriter} under the TRANSPORT-STAMPED
     * request identity. The first write verb on the fleet wire — the operator-steering inversion:
     * durable, attributed messages into the coordination fabric instead of session-bound prompts.
     *
     * **The sender is never a parameter.** `MailboxService.addMessage` resolves the author and its
     * server-stamped principal class from the ambient request context the authenticated ingress
     * bound — so a caller-supplied `from` / sender-shaped field has no path into the flow: the
     * payload below is whitelisted field-by-field, and identity fields are simply never copied.
     * Omitted `priority` / `wakeSuppressed` resolve to the sender-class defaults at the primitive
     * (the operator-steering class: durable-quiet, priority-high drain metadata, wake as a
     * per-message election).
     *
     * Unwired writer → an honest `not-wired` refusal envelope, never a fabricated acceptance; a
     * writer failure throws and is sanitized by `dispatchFleetRequest`.
     *
     * @param {Object}   params
     * @param {String}   params.to               Target identity (`@login`) or `AGENT:*`.
     * @param {String}   params.subject
     * @param {String}   params.body
     * @param {String}   [params.priority]       Omitted → sender-class default.
     * @param {Boolean}  [params.wakeSuppressed] Omitted → sender-class default (human ⇒ quiet).
     * @param {String[]} [params.relatedTickets] Must be an array; a non-array value is rejected before
     *     the writer is invoked (the fleet wire's only schema-less shape guard — the primitive spreads it).
     * @param {String}   [params.inReplyTo]      The MESSAGE id this message answers; a non-string
     *     value is rejected before the writer is invoked.
     * @returns {Promise<Object>|Object} the writer's acceptance (`{messageId, sentAt, …}`), the
     *     `{status:'not-wired'}` refusal when no writer is installed, or `{status:'rejected'}` when
     *     `relatedTickets` is a non-array or `inReplyTo` a non-string.
     */
    composeOperatorMessage(params = {}) {
        const writer = this.composeWriter;

        if (typeof writer?.addMessage !== 'function') {
            return {status: 'not-wired', reason: 'fleet: operator compose writer not wired'}
        }

        const {to, subject, body, relatedTickets, inReplyTo} = params;

        if (inReplyTo !== undefined && typeof inReplyTo !== 'string') {
            return {status: 'rejected', reason: 'inReplyTo must be a message id string'}
        }

        // Shape-guard the one array-typed whitelisted field. The fleet wire has NO schema layer (the
        // MCP transport enforces `String[]`; this verb is the single schema-less caller), and
        // `MailboxService.addMessage` spreads it (`[...relatedTickets]`) — so a non-array string
        // CHAR-SPLITS into garbage WAL refs and a number THROWS mid-send. Reject loudly here rather
        // than corrupt the coordination fabric; `undefined` still omits (sender-class defaults stay
        // the primitive's decision). The whitelist governs WHICH fields cross; this governs the SHAPE.
        if (relatedTickets !== undefined && !Array.isArray(relatedTickets)) {
            return {status: 'rejected', reason: 'relatedTickets must be an array'}
        }

        return invalidateQuestionsAfter(writer.addMessage({
            to, subject, body,
            ...pickKeys(params, ['priority', 'wakeSuppressed', 'relatedTickets', 'inReplyTo'])
        }))
    }

    /**
     * @summary LIFECYCLE-WRITE: sets the operator's present/away mode on the plane and tells the fleet once.
     *
     * The plane refuses any caller that is not a human principal, and answers `changed`. Only a write that
     * changed what readers see updates the host record the seats' Stop hooks read and sends the one non-wake
     * `AGENT:*` notice, so a repeated click announces nothing. A failed notice never undoes the write: the
     * record is the truth, the notice a courtesy.
     * @param {Object} params
     * @param {'present'|'away'} params.mode
     * @param {String} [params.until] ISO time an `away` ends by itself.
     * @returns {Promise<Object>} the plane's `{operatorPresence, changed}` plus `notice` (`{messageId}`,
     *     `{error}`, or `null` when nothing changed), or `{status:'not-wired'}` when no writer is installed.
     */
    async setOperatorPresence({mode, until} = {}) {
        const writer = this.composeWriter;

        if (typeof writer?.setOperatorPresence !== 'function' || typeof writer.addMessage !== 'function') {
            return {status: 'not-wired', reason: 'fleet: operator presence writer not wired'}
        }

        const result = await writer.setOperatorPresence(until === undefined ? {mode} : {mode, until});

        this.operatorPresenceWrites++;

        if (!result?.changed) {
            return {...result, notice: null}
        }

        this.syncOperatorPresenceRecord(result.operatorPresence);

        const {mode: current, until: end} = result.operatorPresence,
              away                        = current === 'away',
              time                        = end ? ` until ${end.slice(0, 16).replace('T', ' ')} UTC` : '';

        try {
            const sent = await writer.addMessage({
                to     : 'AGENT:*',
                subject: `[operator-presence] ${away ? `away${time}` : 'present'}`,
                body   : away
                    ? `The operator is away${time}. Keep driving; an operator-only ask (org admin, credentials, merges) waits for the return in one digest.`
                    : 'The operator is back: an operator-only ask gets a quick answer again.',
                taggedConcepts: ['operator-presence'],
                wakeSuppressed: true
            });

            return {...result, notice: {messageId: sent?.messageId ?? null}}
        } catch (error) {
            return {...result, notice: {error: error?.message ?? String(error)}}
        }
    }

    /**
     * @summary LIFECYCLE-WRITE: sets or clears one seat's voluntary sleep window on the plane (`set_seat_sleep`).
     *
     * Requires an explicit `targetIdentity` so the cockpit never puts the authenticated human operator
     * principal to sleep. Whitelists payload fields before invoking the injected writer, clears any
     * retained presence snapshot on change so the next roster read reflects the new sleep state, and
     * maps closed-set domain refusals (missing wake route, invalid wake time/early/reason) without
     * forwarding raw remote error strings.
     * @param {Object} [params={}] Seat sleep control payload forwarded to `invokeSeatSleep`.
     * @param {'sleep'|'wake'} [params.action] Requested transition (`'sleep'` to hold wakes, `'wake'` to resume).
     * @param {String} [params.targetIdentity] Target seat identity (`@<login>`).
     * @param {String} [params.wakeAt] UTC ISO timestamp or `'operator'` (`sleep` only).
     * @param {Boolean} [params.wakeEarly] Whether high-priority 1:1 DMs wake early (`sleep` only).
     * @param {String|null} [params.reason] Optional short sleep reason (`sleep` only).
     * @returns {Promise<Object>} `{seatSleep, changed}`, `{status: 'not-wired', reason}`, or `{status: 'rejected', code?, reason}`.
     */
    async setSeatSleep(params = {}) {
        const writer = this.composeWriter;

        if (typeof writer?.setSeatSleep !== 'function') {
            return {status: 'not-wired', reason: 'fleet: seat sleep writer not wired'}
        }

        const result = await invokeSeatSleep(writer.setSeatSleep, params);

        if (result?.changed) {
            this.getManager().clearRetainedPresenceSnapshot()
        }

        return result
    }

    /**
     * @summary Mirrors the plane's operator presence into the host record the seats' Stop hooks read, when it
     * differs from the last one this process wrote. A reading that did not answer leaves the record alone, and
     * a failed write is retried by the next reading.
     * @param {Object|null} presence `{mode, since, until}` as the plane reads it.
     * @protected
     */
    syncOperatorPresenceRecord(presence) {
        if (!presence || sameOperatorPresence(presence, this.lastOperatorPresenceRecord)) return;

        if (writeOperatorPresenceRecord(presence)) {
            this.lastOperatorPresenceRecord = presence
        }
    }

    /**
     * @summary READ-OBSERVE: one message in full, read under the TRANSPORT-STAMPED request
     * identity. `MailboxService.getMessage` enforces its own read-path gate and writes no receipt;
     * this verb only routes. An optional `observer` selects the explicit non-stamping observer
     * projection; omission preserves the ordinary authorized detail read.
     * @param {Object} params
     * @param {String} params.messageId
     * @param {Object} [params.observer] Closed `{scope, memorySharing?}` observer mode.
     * @returns {Promise<Object>|Object} the message, `{status:'not-wired'}` when no reader is
     *     installed, or `{status:'rejected'}` for a missing id or invalid observer.
     */
    fleetOwnMessage(params = {}) {
        const {messageId, observer} = params ?? {},
              parsed                = observer === undefined ? null : parseMailboxObserver(observer),
              args                  = parsed && !('error' in parsed) ? {messageId, observer: parsed.observer} : {messageId};

        return callOwnInbox(this.composeWriter, 'getMessage', messageId, args, parsed?.error ?? null)
    }

    /**
     * @summary WRITE: mark one of the operator's own messages read, a receipt under the
     * TRANSPORT-STAMPED request identity. Exactly the named message: the verb has no bulk path.
     * Reading is not resolving, so an open Task stays open.
     * @param {Object} params
     * @param {String} params.messageId
     * @returns {Promise<Object>|Object} the primitive's receipt, `not-wired`, or `rejected`.
     */
    markOwnMessageRead(params = {}) {
        const {messageId} = params ?? {};

        return callOwnInbox(this.composeWriter, 'markRead', messageId, {messageId})
    }

    /**
     * @summary WRITE: move a Task the operator holds, under the TRANSPORT-STAMPED request identity.
     * `MailboxService.transitionTask` decides which moves its recipient may make; this verb only routes.
     * A move it refuses comes back as `{success: false, reason}`: a lost race as the primitive returned
     * it, a refused move with a typed `code` ({@link TASK_REFUSALS}).
     * @param {Object} params
     * @param {String} params.messageId              The MESSAGE that carries the Task.
     * @param {String} params.newState
     * @param {String} [params.expectedCurrentState] Optional guard against a concurrent move.
     * @returns {Promise<Object>|Object} the primitive's answer or refusal, `not-wired`, or `rejected`.
     */
    transitionOwnTask(params = {}) {
        const {messageId, newState, expectedCurrentState} = params ?? {};
        const args                                        = {taskId: messageId, newState};

        if (expectedCurrentState !== undefined) args.expectedCurrentState = expectedCurrentState;

        const answer = callOwnInbox(this.composeWriter, 'transitionTask', messageId, args,
            typeof newState === 'string' && newState ? null : 'newState must be a non-empty string');

        const handled = typeof answer?.then === 'function' ? answer.catch(error => taskRefusalOf(error) ?? Promise.reject(error)) : answer;
        return invalidateQuestionsAfter(handled)
    }

    /**
     * @summary WRITE: execute an approved `requestPublish` revision at most once under Fleet
     * credential custody (`<userData>/brain/fleet`) and `MailboxService` single-writer reservation.
     * Accepts only `requestId` (or `messageId`) and `revisionDigest` from the wire; executor seam
     * overrides (`switchStore`, `custody`, `platform`, `mailbox`, `mediaReader`, `now`) are never
     * forwarded from wire parameters.
     * @param {String|Object} requestOrId
     * @param {String}        [revisionDigest]
     * @returns {Promise<Object>|Object}
     */
    publish(requestOrId, revisionDigest) {
        return requirePublishExecutor(this, 'publish', executor => isPlainObject(requestOrId)
            ? executor.publish(requestOrId.requestId ?? requestOrId.messageId, requestOrId.revisionDigest ?? revisionDigest)
            : executor.publish(requestOrId, revisionDigest))
    }

    /**
     * @summary READ-OBSERVE: read owned-object metrics (`public_metrics` + `non_public_metrics` on X
     * or organization share statistics on LinkedIn) under Fleet custody. Forwards only `providerId`
     * and optional string `{channel, account, requestId}` lookup hints; executor seam overrides are
     * never accepted from wire parameters.
     * @param {String|Object} providerOrParams
     * @returns {Promise<Object>|Object}
     */
    readMetrics(providerOrParams) {
        return requirePublishExecutor(this, 'readMetrics', executor => isPlainObject(providerOrParams)
            ? executor.readMetrics(providerOrParams.providerId, pickStrings(providerOrParams, ['channel', 'account', 'requestId'], {nonEmpty: true}))
            : executor.readMetrics(providerOrParams))
    }

    /**
     * @summary WRITE: outbound third-party reply verb; disabled until X reply automation
     * classification is verified against the primary rules.
     * @param {Object} [params={}]
     * @returns {Promise<Object>}
     */
    reply(params = {}) {
        const executor   = this.getPublishExecutor() ?? createPublishExecutor({resolveIdentityFamily: this.getPublishIdentityFamilyResolver()}),
              safeParams = isPlainObject(params) ? pickStrings(params, ['inReplyTo', 'text', 'channel', 'account']) : {};

        return executor.reply(safeParams)
    }

    /**
     * @summary WRITE: record operator approval of a `requestPublish` revision digest via
     * `MailboxService#approvePublishRevision` under the transport-stamped operator identity.
     * Refuses missing requests or digest/revision mismatches before prompting; without
     * `confirmed: true`, leaves storage untouched and returns the shared `confirmation-required`
     * envelope built strictly from the stored revision matching `revisionDigest`. With
     * `confirmed: true`, requires a positive-integer `revisionNumber` and forwards it to the
     * mailbox writer so edits that preserve `revisionDigest` (such as changing `scheduledFor`)
     * cannot be approved under an older prompt.
     * @param {Object}  params
     * @param {String}  [params.taskId]
     * @param {String}  [params.messageId]
     * @param {String}  params.revisionDigest
     * @param {Number}  [params.revisionNumber] Optional before confirmation (validated if supplied); required positive integer when `confirmed: true`.
     * @param {Boolean} [params.confirmed=false] Explicit person confirmation required before persisting approval.
     * @returns {Promise<Object>|Object}
     */
    approvePublishRevision(params = {}) {
        const confirmed = isPlainObject(params) ? params.confirmed : undefined;
        if (confirmed !== undefined && typeof confirmed !== 'boolean') return {status: 'rejected', reason: 'approvePublishRevision: confirmed must be a boolean'};
        if (confirmed !== true) return askPublishApprovalConfirmation({writer: this.composeWriter, params, resolveViewer: () => this.resolveViewerIdentity()});

        return runPublishWrite(this.composeWriter, {
            op             : 'approvePublishRevision',
            unwiredLabel   : 'approval',
            params,
            refusedFallback: 'approval refused',
            buildPayload   : ({revisionDigest, revisionNumber}) => !isNonEmptyString(revisionDigest)
                ? {status: 'rejected', reason: 'approvePublishRevision: revisionDigest must be a non-empty string'}
                : !(Number.isInteger(revisionNumber) && revisionNumber >= 1)
                    ? {status: 'rejected', reason: 'approvePublishRevision: revisionNumber must be a positive integer'}
                    : {revisionDigest: revisionDigest.trim(), revisionNumber}
        })
    }

    /**
     * @summary WRITE: create a new immutable revision $N + 1$ on a queued `requestPublish` Task via
     * `MailboxService#editPublishRequest` under the transport-stamped operator identity.
     *
     * `MailboxService#editPublishRequest` is the authoritative validator (`ALLOWED_REQUEST_PUBLISH_PATCH_KEYS`)
     * and stamps `createdBy` from the authenticated request context; stripping caller-supplied identity
     * keys from `patch` here is defense-in-depth at the bridge boundary.
     * @param {Object} params
     * @param {String} [params.taskId]
     * @param {String} [params.messageId]
     * @param {Object} params.patch
     * @returns {Promise<Object>|Object}
     */
    editPublishRequest(params = {}) {
        return runPublishWrite(this.composeWriter, {
            op             : 'editPublishRequest',
            unwiredLabel   : 'edit',
            params,
            refusedFallback: 'edit refused',
            buildPayload   : ({patch}) => !isPlainObject(patch)
                ? {status: 'rejected', reason: 'editPublishRequest: patch must be a plain object'}
                : {patch: Object.fromEntries(Object.entries(patch).filter(([key]) => !PUBLISH_PATCH_IDENTITY_KEYS.has(key)))}
        })
    }

    /**
     * @summary READ-OBSERVE: read the per-`(peer, channel)` outbound publish switches (`x` and
     * `linkedin`), audit trail, and any pending promotion proposal for one peer seat.
     * @param {Object} params
     * @param {String} params.peer
     * @returns {Promise<Object>|Object}
     */
    readPublishSwitches(params = {}) {
        const store = this.getPublishSwitchStore();

        if (typeof store?.readPeerSwitches !== 'function') {
            return {status: 'not-wired', state: 'unavailable', reason: 'fleet: publish switch store not wired'}
        }

        if (!isNonEmptyString(params?.peer)) {
            return {status: 'rejected', state: 'unavailable', reason: 'readPublishSwitches: peer must be a non-empty string'}
        }

        return store.readPeerSwitches({peer: params.peer.trim()})
    }

    /**
     * @summary WRITE: update a `(peer, channel)` outbound publish switch with `expectedFrom`
     * optimistic concurrency, mandatory non-empty `reason` on promotion, and append-only audit
     * attribution under the server-stamped viewer identity. Moving to a looser state than the
     * currently stored state (by `SWITCH_STATE_RANK`) requires `confirmed: true`, returning the
     * shared `confirmation-required` envelope without mutating storage otherwise; stricter or
     * equal moves never ask for confirmation.
     * @param {Object}  params
     * @param {String}  params.peer
     * @param {String}  params.channel
     * @param {String}  params.to
     * @param {String}  params.expectedFrom
     * @param {String}  [params.reason]
     * @param {Boolean} [params.confirmed=false] Explicit person confirmation required for upward moves.
     * @returns {Promise<Object>|Object}
     */
    setPublishSwitch(params = {}) {
        const store = this.getPublishSwitchStore();
        if (typeof store?.setSwitch !== 'function') return {status: 'not-wired', reason: 'fleet: publish switch store not wired'};
        const viewer = this.resolveViewerIdentity();
        if (!viewer?.ok) return viewer;
        const {peer, channel, to, expectedFrom, reason, confirmed} = isPlainObject(params) ? params : {};
        if (confirmed !== undefined && typeof confirmed !== 'boolean') return {status: 'rejected', reason: 'setPublishSwitch: confirmed must be a boolean'};
        const apply = () => store.setSwitch({peer, channel, to, expectedFrom, reason, who: viewer.agentIdentityNodeId});

        return confirmed === true ? apply() : askPublishSwitchConfirmation({store, peer, channel, to, expectedFrom, reason, apply})
    }

    /**
     * @summary READ-OBSERVE: one agent's viewer-admitted mailbox mirror — the S1 snapshot the FM
     * cockpit's AgentDetail mailbox tab renders. Rides the `registryBridge` as a **read** verb; it
     * carries NO lifecycle-write authority, and structurally no mutation verb exists on this path
     * (operator-side mark-read would mutate the agent's own turn-start signal).
     *
     * **The read executes under the transport-stamped viewer, never a caller claim.** The Fleet
     * ingress admits requests behind Host/Origin/bearer gates and stamps the server-resolved viewer
     * into the request context; the launch entry wires {@link #mailboxMirrorSource} to resolve the
     * bound identity from that context PER REQUEST. Loopback locality is not a viewer identity —
     * which is why an unwired source (an entry that has not composed the launch contract) still
     * answers an honest `unavailable` rather than pretending admission.
     *
     * Admission is decided by the Memory Core primitive's own fail-closed `CAN_READ_INBOX_OF` gate,
     * never re-implemented here or in {@link #mailboxMirrorSource} — this verb only routes. An
     * unwired source degrades through the adapter's OWN pure half so the not-wired snapshot is
     * shape-identical to a live one and cannot drift from it: same `{capability, admission, rows,
     * page}` envelope, `admission.state: 'unavailable'`, zero rows. It never returns an empty inbox
     * for a missing feed — "this agent has no mail" and "we cannot see this agent's mail" are
     * different claims, and only the producer is entitled to the first.
     * @param {Object} [params] Ordinary mode accepts `{subjectAgentId, limit, offset}` for the direct subject-agent
     *     mirror. Explicit `{observer}` mode instead routes only its closed observer scope and bounded mailbox
     *     filters/page to the Memory Core observer read, returning that canonical answer unchanged.
     * @returns {Promise<Object>|Object} The Memory Core observer answer, or `{capability, admission, rows, page}`
     *     for the ordinary S1 mirror snapshot.
     */
    fleetMailboxMirror(params = {}) {
        if (params?.observer !== undefined) {
            if (MAILBOX_OBSERVER_IDENTITY_FIELDS.some(field => params[field] !== undefined)) {
                return {status: 'rejected', reason: 'fleet: observer reads do not accept caller identity selectors'}
            }

            const parsed = parseMailboxObserver(params.observer);

            if ('error' in parsed) {
                return {status: 'rejected', reason: `fleet: ${parsed.error}`}
            }

            if (typeof this.composeWriter?.observeMessages !== 'function') {
                return {status: 'not-wired', reason: 'fleet: operator inbox observer read not wired'}
            }

            return this.composeWriter.observeMessages(mailboxObserverListArgs(params, parsed.observer))
        }

        return this.mailboxMirrorSource
            ? this.mailboxMirrorSource.readMailboxMirror(params)
            : createFleetMailboxMirrorSnapshot({
                error  : 'fleet mailbox mirror source not wired',
                page   : {limit: params?.limit ?? DEFAULT_FLEET_MAILBOX_MIRROR_LIMIT, offset: params?.offset ?? 0},
                subject: params?.subjectAgentId ?? null
            });
    }

    /**
     * @summary Whoami — the identity-bootstrap read verb: the SERVER-stamped viewer identity from
     * the authenticated request context, never a caller claim.
     *
     * The one consumer problem this solves: the mirror's explicit-subject contract refuses an
     * omitted `subjectAgentId` by design (no self-defaulting at a trust boundary), but
     * `admission.viewerIdentity` only arrives IN a read result — circular for the FIRST own-inbox
     * read. Whoami is the missing bootstrap leg of "the client SAYS self, and the admission stamp
     * proves it": the cockpit calls this, then passes the returned @-id EXPLICITLY as the subject,
     * and the mirror's admission re-stamps and proves it.
     *
     * Fail-closed in both refusal shapes: an unwired source (no composed launch contract) answers
     * `source not wired`; a wired source under an UNBOUND request context answers `viewer identity
     * unbound` — never a fallback identity, never an empty-string viewer.
     * @returns {Object} `{ok: true, agentIdentityNodeId}` or `{ok: false, error}`
     */
    resolveViewerIdentity() {
        if (!this.viewerIdentitySource) {
            return {ok: false, error: 'fleet viewer identity source not wired'};
        }

        const agentIdentityNodeId = this.viewerIdentitySource.resolveViewerIdentity();

        return agentIdentityNodeId
            ? {ok: true, agentIdentityNodeId}
            : {ok: false, error: 'viewer identity unbound — authenticated ingress required'};
    }

    /**
     * @summary READ-OBSERVE: the assembled fleet-roster cockpit snapshot — the DTO the FM cockpit's
     * fleet grid renders from. This is the **assembler** the ratified fleet↔identity join design places Brain-side:
     * it gathers the shipped reads (`listAgents` roster + `fleetStatus` repo state +
     * `fleetRuntimeStatus` live process truth), joins each agent onto its plane-sourced display
     * facts through the ONE {@link #getIdentityResolver} seam (`family` from the connected plane or
     * single-vendor harness, `engineTag` as current-model metadata), stamps the launch-derived truth
     * per agent (`launchable` = the family is in the
     * launch-templated subset; `authMode` = `'marker' | 'in-app' | 'env-key' | null` — both DERIVED at read
     * time from the launch seam, never a second hand-maintained list, so a family becomes
     * cockpit-launchable exactly when its template lands; `launchRefusal` = why the start verb refuses the
     * seat, or `null`: the seat's own refusal from the same {@link launchRefusalOf} the verb reads, else the reason of
     * the lifecycle's `startGate` while the Fleet refuses every Start), stamps each seat's participation
     * and display facts from the presence report (`participationRead` says whether that report
     * answered), and hands the enriched agents to the Body-side pure map (`createFleetCockpitStatus` — which never
     * imports `ai/graph` or the Brain launch seam; the hemisphere boundary holds, the Body only hoists what arrives
     * stamped). The same gate rides the DTO once as `startGate`, since a seat's own refusal hides it on that row.
     *
     * Rides the authenticated `registryBridge` as a **read** verb; it carries NO lifecycle-write /
     * restart authority (the R3 read-observe ÷ lifecycle-write seam). A seat absent from the plane
     * can use its declared single-vendor harness family; unknown families emit `'unknown'` explicitly.
     * Activity stays on its own {@link #fleetActivity} verb. Lane stamps read the lanes that source holds
     * (`readHeldLaneSnapshot`) synchronously; this read never requests another page of its own.
     * @returns {Object} the serializable cockpit DTO `{sources, capabilities, startGate, operatorPresence, rows, events}`.
     */
    async fleetRoster() {
        const
            me             = this,
            manager        = me.getManager(),
            resolve        = me.getIdentityResolver(),
            presenceWrites = me.operatorPresenceWrites;

        // The S2 telltale axes join the roster here: each producer snapshot becomes per-row state +
        // one capability. Fail-honest end to end: an un-injected producer — or a manager seam
        // without the producer method at all — yields not-wired/unknown, never a guessed state.
        // Read concurrently: the axes share no state, so serializing them would just add the
        // slower one's latency to every roster read.
        const [wake, throttle, presence] = await Promise.all([
            manager.fleetWakeStatus?.()     ?? null,
            manager.fleetThrottleStatus?.() ?? null,
            manager.fleetPresenceStatus?.() ?? null
        ]);

        // A presence written elsewhere, an expired away or this process's restart reaches the host record here,
        // unless a presence write completed while this read was out: the next read publishes what it missed
        if (me.operatorPresenceWrites === presenceWrites) {
            me.syncOperatorPresenceRecord(presence?.operatorPresence ?? null)
        }

        // A seat's participation is its identity node's, which the presence report carries; a report that never
        // answered leaves it unread rather than falling back to any local file
        const
            presenceById = new Map((presence?.states ?? []).map(entry => [entry.agentId, entry])),
            startGate    = manager.getLifecycleService().startGate();

        const agents = (me.getRegistry().listAgents() ?? []).map(agent => {
            const entry = presenceById.get(agent.id);

            return {
                ...agent,
                ...(!agent.displayName && entry?.identityDisplay?.displayName ? {displayName: entry.identityDisplay.displayName} : {}),
                ...resolve(agent.githubUsername ?? agent.id, {planeIdentity: entry?.identityDisplay ?? null}),
                participationStatus: entry?.participation?.status ?? null,
                participationReason: entry?.participation?.reason ?? null,
                participationSince : entry?.participation?.since ?? null,
                participationRead  : entry?.participationRead ?? {state: 'unread', reason: 'presence producer not wired'},
                launchable         : LAUNCHABLE_HARNESS_TYPES.includes(agent.harnessType),
                launchRefusal      : launchRefusalOf(agent, entry?.participation) ?? startGate?.reason ?? null,
                authMode           : getHarnessAuthMode(agent.harnessType)
            }
        });

        return createFleetCockpitStatus({
            agents,
            fleetStatus       : manager.fleetRepoStatus() ?? [],
            runtimeStatus     : manager.fleetRuntimeStatus() ?? [],
            harnessGenerations: manager.fleetHarnessGenerations?.() ?? null,
            wakeStatus        : wake?.states ?? [],
            throttleStatus    : throttle?.states ?? [],
            presenceStatus    : presence?.states ?? [],
            operatorPresence  : presence?.operatorPresence ?? null,
            laneStatus        : me.activitySource?.readHeldLaneSnapshot?.() ?? null,
            startGate,
            capabilities      : createFleetRosterCapabilities({wake, throttle, presence})
        });
    }

    /**
     * @summary Narrow typed handler for manual seat family confirmation. Stamps authenticated
     * provenance strictly from `admission` (never `params`), requires current `operatesSeat`, and
     * returns only bounded secret-free status or receipt data to the Body.
     * @param {Object} params Closed confirmation payload including opaque `retryToken`.
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @returns {Promise<Readonly<Object>>|Readonly<Object>}
     */
    confirmSeatFamily(params, admission = null) {
        return dispatchManualFamilyAct(this, 'confirm', 'confirmSeatFamily', params, admission)
    }

    /**
     * @summary Narrow typed handler for manual seat family correction naming the original admission
     * and requiring the original confirming principal to still operate the seat. Returns only
     * bounded secret-free status or receipt data to the Body.
     * @param {Object} params Closed correction payload including `targetAdmissionId`, `reason`, and `retryToken`.
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @returns {Promise<Readonly<Object>>|Readonly<Object>}
     */
    correctSeatFamily(params, admission = null) {
        return dispatchManualFamilyAct(this, 'correct', 'correctSeatFamily', params, admission)
    }

    /**
     * @summary Reads seat family Detail over the canonical transport, fencing a relayed result to
     * the same local mirror, connection and independently held target.
     * @param {Object} params Host request `{seatId}` or canonical exact binding query.
     * @param {Object|null} [admission=null] Server-stamped operator provenance.
     * @returns {Promise<Readonly<Object>>}
     */
    async fleetSeatFamilyDetail(params, admission = null) {
        const client = this.planeFleet;
        if (!client) {
            return this.manualFamilyActHandler?.readSeatFamilyDetail?.(params, admission) ??
                seatFamilyDetailUnavailable({code: 'family-detail-not-wired'});
        }
        if (!params || !Object.hasOwn(params, 'seatId') || !isSeatFamilyIdentifier(params.seatId) ||
            Object.keys(params).some(key => key !== 'seatId' && (key !== 'includeKnownFamilies' || params[key] !== true))) {
            return seatFamilyDetailUnavailable({code: 'invalid-family-detail-query'});
        }

        const {seatId, includeKnownFamilies} = params;
        const registry                       = this.getRegistry(), lifecycle = this.getManager().getLifecycleService();
        const readQuery                      = () => parseSeatFamilyDetailQuery({
            seatId, ...(includeKnownFamilies ? {includeKnownFamilies} : {}),
            incarnation: registry.getDefinition(seatId)?.planeBindingIncarnation,
            target     : lifecycle.readStartBindingTarget?.(seatId) ?? null
        });
        const query = readQuery();
        if (!query) return seatFamilyDetailUnavailable({seatId, code: 'local-binding-unproved'});
        const result  = await client.readSeatFamilyDetail(query);
        const current = readQuery();
        if (client !== this.planeFleet || current?.incarnation !== query.incarnation ||
            current.target?.planeId !== query.target?.planeId || current.target?.dataRoot !== query.target?.dataRoot) {
            return seatFamilyDetailUnavailable({...query, code: 'selection-changed'});
        }
        return result;
    }

    /**
     * @summary READ-OBSERVE: lists recorded ACP transcript sessions for one seat with `title`,
     * `begin`, `end`, `turns`, and `lastLine`.
     * @param {Object} [params={}]
     * @returns {Promise<Object>|Object}
     */
    listTranscripts(params = {}) {
        return typeof this.transcriptSource?.listTranscripts === 'function'
            ? this.transcriptSource.listTranscripts(params)
            : listSeatTranscriptsFromHost(this.getRegistry().getAgentsRoot(), params)
    }

    /**
     * @summary READ-OBSERVE: reads entries from one recorded ACP transcript session, bounded to
     * 200 entries and 256 KB. An unknown session returns an empty entry list with a reason.
     * @param {Object} [params={}]
     * @returns {Promise<Object>|Object}
     */
    readTranscript(params = {}) {
        return typeof this.transcriptSource?.readTranscript === 'function'
            ? this.transcriptSource.readTranscript(params)
            : readSeatTranscriptFromHost(this.getRegistry().getAgentsRoot(), params)
    }

    /**
     * @summary READ-OBSERVE: reads persisted per-day token, cost, turn, and context usage lines for one seat.
     * @param {Object} [params={}]
     * @returns {Promise<Object>|Object}
     */
    readSeatUsage(params = {}) { return typeof this.usageSource?.readSeatUsage === 'function' ? this.usageSource.readSeatUsage(params) : readSeatUsageFromHost(this.getRegistry().getAgentsRoot(), params) }

    /**
     * @summary READ-OBSERVE: lists waiting ACP permission requests across seats operated by the
     * admitted viewer, ordered oldest first.
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @returns {Object}
     */
    listPermissionRequests(params = {}, admission = null) { return (this.permissionService ?? PermissionService).listPermissionRequests(params, admission, {registry: this.getRegistry()}) }

    /**
     * @summary LIFECYCLE-WRITE: answers one waiting ACP permission request under server-stamped
     * operator admission, refusing any viewer who does not operate the request's seat.
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @returns {Object}
     */
    answerPermission(params = {}, admission = null) { return (this.permissionService ?? PermissionService).answerPermission(params, admission, {registry: this.getRegistry()}) }

    /**
     * @summary LIFECYCLE-WRITE: begins one ACP seat login (`agent` or `terminal`) under server-stamped
     * operator admission, refusing unauthorized callers, unknown methods, or concurrent logins.
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @returns {Promise<Object>}
     */
    startSeatLogin(params = {}, admission = null) { return (this.loginService ?? LoginService).startSeatLogin(params, admission, {registry: this.getRegistry()}) }

    /**
     * @summary LIFECYCLE-WRITE: sets one ACP config option (`model`, `mode`, `thought_level`, boolean,
     * or any agent-offered option) on an operator's seat under server-stamped admission.
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` from Fleet admission.
     * @returns {Promise<Object>}
     */
    setSeatOption(params = {}, admission = null) { return (this.optionService ?? OptionService).setSeatOption(params, admission, {registry: this.getRegistry()}) }

    /**
     * @summary LIFECYCLE-WRITE: sends a person's prompt text to an ACP seat under server-stamped
     * operator admission, answering immediately with `started` or `queued` (`ahead`).
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` or local custody admission.
     * @returns {Object}
     */
    promptSeat(params = {}, admission = null) { return (this.promptService ?? PromptService).promptSeat(params, admission, {registry: this.getRegistry()}) }

    /**
     * @summary LIFECYCLE-WRITE: cancels the running turn on an ACP seat under server-stamped
     * operator admission without stopping the agent process.
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped `{ownerPrincipal}` or local custody admission.
     * @returns {Object}
     */
    cancelSeatTurn(params = {}, admission = null) { return (this.promptService ?? PromptService).cancelSeatTurn(params, admission, {registry: this.getRegistry()}) }

    /**
     * @summary READ-OBSERVE: lists the ACP registry gallery catalog enriched with offline install
     * state, deterministic `installed | free | other` grouping, and icon proxy paths.
     * @param {Object} [params={}]
     * @returns {Promise<Object>}
     */
    listAcpRegistryAgents(params = {}) { return (this.galleryService ?? GalleryService).listGalleryAgents(params) }

    /**
     * @summary READ-OBSERVE: returns combined ACP registry and pre-download installation inspection
     * details for one agent, or `{found: false, agentId}` when unknown.
     * @param {Object} [params={}]
     * @returns {Promise<Object>}
     */
    inspectAcpRegistryAgent(params = {}) { return (this.galleryService ?? GalleryService).inspectGalleryAgent(params) }

    /**
     * @summary READ-OBSERVE: a GUI seat's host display catalog, persisted target, last captured rect, and placement.
     * @param {Object} params `{agentId}`.
     * @returns {Promise<Object>}
     */
    getSeatWindowState(params) { return this.getManager().getSeatWindowState(params) }

    /**
     * @summary LIFECYCLE-WRITE: sets or clears a GUI seat's explicit window target without erasing `lastCaptured`.
     * @param {Object} params `{agentId, target}`.
     * @returns {Promise<Object>}
     */
    setSeatWindowTarget(params) { return this.getManager().setSeatWindowTarget(params) }

    /**
     * @summary LIFECYCLE-WRITE: adopts a running GUI seat's current native window bounds and display as its target.
     * @param {Object} params `{agentId}`.
     * @returns {Promise<Object>}
     */
    adoptSeatWindowTarget(params) { return this.getManager().adoptSeatWindowTarget(params) }

    /**
     * @summary LIFECYCLE-WRITE: applies a GUI seat's saved target to its exact running PID/window with display validation.
     * @param {Object} params `{agentId}`.
     * @returns {Promise<Object>}
     */
    applySeatWindowTarget(params) { return this.getManager().applySeatWindowTarget(params) }

    /**
     * @summary READ-OBSERVE: fetches/serves and sanitizes one ACP registry agent SVG icon via the
     * SSRF-hardened on-disk cache proxy.
     * @param {Object|String} [params={}]
     * @returns {Promise<Object>}
     */
    getAcpRegistryIcon(params = {}) { return (this.galleryService ?? GalleryService).getCleanedIcon(params) }

    /**
     * @summary READ-OBSERVE: returns lane decisions from `orchestrator.lms.laneRecordPath`, live
     * LM Studio residency (`lms ps --json`: loaded flag, held memory, unload/against-decision
     * status), record health, and host applicability for the embedding and chat lanes.
     * @returns {Promise<Object>|Object}
     */
    getModelLaneState() { return this.modelLaneService ? this.modelLaneService.getModelLaneState() : createNotApplicableModelLaneState() }

    /**
     * @summary LIFECYCLE-WRITE: updates one LM Studio model lane (`'embedding'` or `'chat'`) under
     * server-stamped Fleet admission, refusing seats, unstamped callers, and forged provenance
     * (does not enforce interactive human confirmation yet).
     * @param {Object}      [params={}]
     * @param {Object|null} [admission=null] Server-stamped admission from Fleet transport.
     * @returns {Promise<Object>|Object}
     */
    setModelLaneState(params = {}, admission = null) { return this.modelLaneService ? this.modelLaneService.setModelLaneState(params, admission) : refuseUnwiredModelLaneSet(params, admission, {listRegisteredSeatIds: () => this.getRegistry().listAgents().map(entry => entry.id)}) }
}

export default Neo.setupClass(FleetControlBridge);
