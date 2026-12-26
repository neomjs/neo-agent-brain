import boundRosterRead              from './boundRosterRead.mjs';
import {
    createFleetMailboxMirrorRow,
    DEFAULT_FLEET_MAILBOX_MIRROR_LIMIT,
    MAX_FLEET_MAILBOX_MIRROR_LIMIT
} from './fleetMailboxMirrorAdapter.mjs';

/**
 * @module ai/services/fleet/fleetOwnQuestions
 * @summary Viewer-scoped operator own-questions reader and retained-count cache used by
 * {@link Neo.ai.services.fleet.FleetControlBridge}. Reads open and recently expired A2A Tasks
 * through `composeWriter.observeMessages` without recording `seenAt`, coalescing concurrent
 * `fleetOpenWork` count reads per `(composeWriter, viewerIdentity)` across cache invalidations.
 */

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
export const QUESTION_VIEWS = Object.freeze({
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
 */
export function invalidateQuestionsAfter(outcome) {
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
export function questionPage(params) {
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
 * reason, never an empty list or a zero.
 * @param {Object|null} seam The bridge's `composeWriter`.
 * @param {{limit: Number, offset: Number}} page
 * @param {Object} [view=QUESTION_VIEWS.open]
 * @param {Object} [options={}]
 * @param {Number|null} [options.timeoutMs=null] Optional axis deadline in ms; when finite and positive,
 *     bounded via {@link module:ai/services/fleet/boundRosterRead} so expired waits degrade only this view.
 * @returns {Promise<Object>} `{state, reason, count, rows, page, capturedAt}`, plus `since` for the expired view.
 */
export async function readOwnQuestions(seam, page, view = QUESTION_VIEWS.open, {timeoutMs = null} = {}) {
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

    if (!Number.isInteger(answer?.totalCount) || !Array.isArray(answer?.messages)) {
        return unavailable(`fleet: the ${view.label} read answered without a complete count`)
    }

    if (typeof answer.truncated !== 'boolean') {
        return unavailable(`fleet: the ${view.label} read answered without its continuation`)
    }

    if (windowed && typeof answer.expiredSince !== 'string') {
        return unavailable(`fleet: the ${view.label} read answered without its window`)
    }

    const
        observedAt = new Date().toISOString(),
        rows       = answer.messages.filter(Boolean).map(message => createFleetMailboxMirrorRow(message, observedAt)),
        window     = {
            limit : Number.isInteger(answer.limit)  ? answer.limit  : page.limit,
            offset: Number.isInteger(answer.offset) ? answer.offset : page.offset
        };

    return {
        state     : 'ok',
        reason    : null,
        count     : answer.totalCount,
        rows,
        page      : {...window, count: rows.length, hasMore: answer.truncated},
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
 */
export async function readRetainedQuestions(bridge, {timeoutMs = null, maxAgeMs = 0, now = Date.now} = {}) {
    const
        writer         = bridge?.composeWriter ?? null,
        viewerIdentity = typeof bridge?.viewerIdentitySource?.resolveViewerIdentity === 'function'
            ? bridge.viewerIdentitySource.resolveViewerIdentity()
            : null,
        clock          = typeof now === 'function' ? now : Date.now,
        nowMs          = () => {
            const value = clock();
            return typeof value === 'number' ? value : new Date(value).getTime()
        },
        fetchPair      = async () => {
            const [open, expired] = await Promise.all([
                readOwnQuestions(writer, {limit: 1, offset: 0}, QUESTION_VIEWS.open,    {timeoutMs}),
                readOwnQuestions(writer, {limit: 1, offset: 0}, QUESTION_VIEWS.expired, {timeoutMs})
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

    let byViewer = QUESTIONS_CACHE_BY_WRITER.get(writer);

    if (!byViewer) {
        byViewer = new Map();
        QUESTIONS_CACHE_BY_WRITER.set(writer, byViewer)
    }

    const entry = byViewer.get(viewerIdentity);

    if (maxAgeMs > 0 && entry?.epoch === questionsCacheEpoch && entry.value && nowMs() - entry.settledAtMs <= maxAgeMs) {
        return entry.value
    }

    if (entry?.inFlight && entry.inFlightEpoch === questionsCacheEpoch) {
        return entry.inFlight
    }

    const
        startEpoch = questionsCacheEpoch,
        inFlight   = fetchPair().then(questions => {
            const current = byViewer.get(viewerIdentity);

            if (current?.inFlight === inFlight) current.inFlight = null;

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
        }, error => {
            const current = byViewer.get(viewerIdentity);

            if (current?.inFlight === inFlight) current.inFlight = null;
            throw error
        });

    byViewer.set(viewerIdentity, {...(entry ?? {}), inFlight, inFlightEpoch: startEpoch});

    return inFlight
}
