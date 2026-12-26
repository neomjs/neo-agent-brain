import {DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT} from './fleetPrLaneActivityAdapter.mjs';
import {redactCredentials}                  from './redactCredentials.mjs';
import {FLEET_COCKPIT_SOURCES}              from '../../../src/fleet/contract/cockpit.mjs';

/**
 * @module ai/services/fleet/fleetActivityComposer
 * @summary The producer for `FleetControlBridge.activitySource` — one bounded `{capability, events}`
 * snapshot composed from the landed A2A and PR/lane adapters.
 *
 * The bridge has consumed `readActivitySnapshot(params)` since it was written, and nothing ever
 * produced it: the capability's own name (`fleet:activity-adapters`) promised a composition that did
 * not exist, so `fleetActivity` answered `not-wired` permanently, by construction.
 *
 * **Composing two truths means composing two capabilities, and that is the whole design.** Events
 * merge trivially; sight does not. A composite may only claim `wired` when EVERY contributing adapter
 * is wired — because a caller reading `wired` concludes it is seeing the fleet's activity, and one
 * blind adapter makes that false while leaving the event list looking perfectly healthy. A degraded
 * adapter's missing events are indistinguishable from quiet ones, so the capability is the only place
 * that difference can survive.
 *
 * The adapters are INJECTED readers, never imported singletons: the mailbox / PR read paths own
 * identity binding and read permissions, so composing must not smuggle a second path to them.
 */

/**
 * @summary The contributing slots, named by the COMPOSER rather than by the adapters.
 *
 * A slot is what this module asked; `capability.source` is what the adapter says it is. Attributing a
 * failure by the adapter's self-report lets a broken contributor blame a healthy one — the reason
 * line an operator debugs from must come from the party that knows which slot it called.
 * @type {Object}
 */
export const FLEET_ACTIVITY_SLOTS = Object.freeze({
    a2a     : 'a2a',
    prLane  : 'pr-lane',
    rotation: 'rotation',
    gitlab  : 'gitlab'
});

/**
 * @summary The cap on a failure reason reaching the cockpit.
 * @type {Number}
 */
export const FLEET_ACTIVITY_REASON_MAX = 200;

/**
 * @summary The hard ceiling on events a caller may request — a MAXIMUM, not a default.
 *
 * `DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT` is what a caller gets when it asks for nothing; this is what
 * it gets when it asks for everything. Without the distinction, refusing `-1` and `NaN` while
 * obeying `1e9` guards the malformed case and leaves the one that matters: `params` arrives over the
 * wire from the App Worker, so the ceiling was caller-chosen against a producer that fans out to
 * every adapter.
 *
 * 4× the default: generous enough that no honest caller meets it, bounded enough that a dishonest
 * one cannot turn one request into an unbounded read of the mailbox and GitHub at once.
 * @type {Number}
 */
export const FLEET_ACTIVITY_BOUND_MAX = 200;

/**
 * @summary The observer selector the lane record reads with: the team breadth, which a deployment that holds a
 * narrower sharing policy answers clamped. Every lane claim is an `AGENT:*` broadcast, whose cohort is agents only,
 * so a human viewer's own mailbox never holds one. The observer read admits them and changes no receipt.
 * @type {Object}
 */
export const FLEET_LANE_OBSERVER = Object.freeze({memorySharing: 'team', scope: 'all'});

/**
 * @summary How long one lane observation stands before a live read asks for the next. A mailbox page costs about a
 * second on a team plane and a lane lives for hours, so lanes refresh once a minute instead of on every poll.
 * @type {Number}
 */
export const FLEET_LANE_OBSERVATION_INTERVAL = 60000;

/**
 * @summary Resolves the event bound, refusing values that would silently unbound the read.
 *
 * `params.limit ?? limit` accepted `-1`, `NaN`, `0` and `'50'` — a caller-supplied bound reaches the
 * adapters verbatim, so a bad one is a caller-controlled unbounded read rather than a display quirk.
 * An unusable bound falls back to the configured default instead of being obeyed.
 *
 * @param {*} requested The caller's `limit`.
 * @param {Number} fallback The configured default.
 * @returns {Number}
 * @private
 */
function normalizeBound(requested, fallback) {
    const value = Number(requested);

    // Two different refusals, and the first cut only had one. An unusable bound falls back to the
    // default; a USABLE but unbounded one is clamped. `Number.isInteger(1e9) && 1e9 > 0` is true, so
    // checking only well-formedness let the exact read this guard exists to stop walk through the
    // front door — the reason string was already capped in this same file, and the count was not.
    //
    // `fallback` is validated at construction rather than clamped here: `Math.min(-1, MAX)` is `-1`
    // and `Math.min(NaN, MAX)` is `NaN`, so clamping a configured bound obeys a misconfiguration as
    // readily as it obeyed a hostile one. A bad config is a defect to surface, not a value to repair.
    return Number.isInteger(value) && value > 0 ? Math.min(value, FLEET_ACTIVITY_BOUND_MAX) : fallback
}

/**
 * @summary Resolves the page offset. Like `limit` it arrives over the wire, so anything but a
 * positive integer reads the first page rather than reaching the mailbox.
 *
 * Only the A2A lane pages: the PR/lane adapter slices by `limit` alone and answers its newest rows
 * at any offset, so a history read names `slots: ['a2a']` as well.
 * @param {*} requested The caller's `offset`.
 * @returns {Number}
 * @private
 */
function normalizeOffset(requested) {
    return Number.isInteger(requested) && requested > 0 ? requested : 0
}

/**
 * @summary Resolves the slots a read asks. A caller that wants one lane names it, as a history read
 * of the mailbox does, and the composite capability then speaks for the slots asked. A selection with
 * no known slot asks every slot, as a live read does.
 * @param {*} requested The caller's `slots`: names from {@link FLEET_ACTIVITY_SLOTS}.
 * @param {Object[]} slots Every `{read, slot}` this source composes.
 * @returns {Object[]}
 * @private
 */
function selectSlots(requested, slots) {
    const
        names  = new Set(Array.isArray(requested) ? requested : []),
        chosen = slots.filter(({slot}) => names.has(slot));

    return chosen.length ? chosen : slots
}

/**
 * @summary Caps operator-facing text at `max`, marking the elision.
 *
 * @param {String} raw
 * @param {Number} max
 * @returns {String}
 * @private
 */
function capText(raw, max) {
    return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw
}

/**
 * @summary Renders a failure into a reason safe to hand a cockpit.
 *
 * Adapter errors carry filesystem paths, tokens and query fragments. A capability reason is rendered
 * verbatim to an operator and travels through the projection, so it is a leak surface and an unbounded
 * one: an error's `message` has no length contract. Capped and stripped of newlines so one failure
 * cannot flood or restructure the pane it lands in.
 *
 * Redaction is delegated to `redactCredentials`, the single Fleet redaction authority — a private
 * table here would be the sixth copy of a contract that already drifted across five adapters, which
 * is the exact defect that module exists to end. Redaction still runs BEFORE the cap: capping first
 * is not merely insufficient — it is dangerous, severing a token and leaving the prefix that still
 * authenticates while reporting the string as handled.
 *
 * @param {*} failure Error or string.
 * @returns {String}
 * @private
 */
function redactReason(failure) {
    const raw = `${failure?.message ?? failure ?? 'unknown failure'}`.replace(/\s+/g, ' ').trim();

    return capText(redactCredentials(raw), FLEET_ACTIVITY_REASON_MAX)
}

/**
 * @summary Reads one slot, containing every failure mode as that slot's degraded capability.
 *
 * `Promise.resolve(read(params))` does NOT contain a synchronous throw — the call is evaluated before
 * the wrapper exists, so the error escapes the `.catch` and takes the whole snapshot down. An async
 * stub cannot surface that; a real adapter validating its arguments throws exactly that way. `await`
 * inside `try` contains both shapes.
 *
 * A malformed return is contained too: a contributor that answers `undefined`, or without a
 * capability, has not reported sight, and inventing one for it is the failure this module exists to
 * prevent.
 *
 * @param {Function} read The slot's reader.
 * @param {String} slot The composer-owned slot name.
 * @param {Object} params Bounds forwarded to the adapter.
 * @param {String} capturedAt ISO capture stamp.
 * @returns {Promise<{capability: Object, events: Object[]}>}
 * @private
 */
async function readSlot(read, slot, params, capturedAt) {
    // `slot` is carried as a FIELD, not baked into the reason text. The first cut prefixed the reason
    // with `${slot}: ` and omitted the field the healthy return below sets — so `composeCapability`
    // read `capability.slot` as undefined and attributed a named failure to `unknown slot`, on top of
    // the prefix it adds itself. The two return paths of one function disagreed about the contract.
    const degraded = reason => ({
        capability: {source: FLEET_COCKPIT_SOURCES.activity, state: 'degraded', confidence: 'none', capturedAt, slot, reason: redactReason(reason)},
        counts    : [],
        events    : []
    });

    let snapshot;

    try {
        snapshot = await read(params)
    } catch (error) {
        return degraded(error)
    }

    if (snapshot === null && slot === FLEET_ACTIVITY_SLOTS.gitlab) {
        return null
    }

    if (!snapshot?.capability) {
        return degraded('returned no capability')
    }

    return {
        // The slot owns the attribution: an adapter's own `source` is its claim about itself, and a
        // composite reason built from it lets a broken contributor name a healthy slot.
        capability: {...snapshot.capability, slot},
        scanned   : Number.isInteger(snapshot.scanned) && snapshot.scanned >= 0 ? snapshot.scanned : null,
        counts    : Array.isArray(snapshot.counts) ? snapshot.counts : [],
        events    : Array.isArray(snapshot.events) ? snapshot.events : [],
        ...(slot === FLEET_ACTIVITY_SLOTS.a2a && snapshot.a2a ? {a2a: structuredClone(snapshot.a2a)} : {}),
        ...(slot === FLEET_ACTIVITY_SLOTS.prLane && snapshot.lanes ? {lanes: structuredClone(snapshot.lanes)} : {})
    }
}

/**
 * @summary Merges two adapter snapshots into one, newest-first and bounded.
 *
 * @param {Object[]} events Every contributing adapter's events.
 * @param {Number} limit Maximum rows to return.
 * @returns {Object[]}
 * @private
 */
function boundEvents(events, limit) {
    const seen = new Set();

    return events
        // Stable identity is an ingress contract, not something the view may synthesize. Missing
        // ids are omitted; repeated ids name one producer fact and collapse newest-first.
        .filter(event => typeof event?.eventId === 'string' && event.eventId.trim())
        .sort((left, right) => String(right?.occurredAt ?? '').localeCompare(String(left?.occurredAt ?? '')))
        .filter(event => {
            if (seen.has(event.eventId)) {
                return false
            }

            seen.add(event.eventId);
            return true
        })
        .slice(0, limit)
}

/**
 * @summary Keeps only source-qualified count rows whose producer proves completeness.
 *
 * The composer does not aggregate across slots: a complete mailbox total beside an uncounted
 * PR/lane corpus is a complete mailbox total, never a fleet total. Duplicate source/scope rows
 * collapse to the newest capture.
 * @param {Object[]} contributions Slot snapshots.
 * @returns {Object[]}
 * @private
 */
function composeCounts(contributions) {
    const rows = new Map();

    contributions.flatMap(contribution => contribution.counts || []).forEach(row => {
        const valid = typeof row?.source === 'string' && row.source
            && (row.scope === 'last24h' || row.scope === 'total')
            && row.complete === true
            && Number.isInteger(row.value) && row.value >= 0
            && !Number.isNaN(Date.parse(row.capturedAt));

        if (!valid) {
            return
        }

        const key      = `${row.source}:${row.scope}`,
              previous = rows.get(key);

        if (!previous || Date.parse(row.capturedAt) >= Date.parse(previous.capturedAt)) {
            rows.set(key, {...row})
        }
    });

    return [...rows.values()].sort((left, right) => {
        const sourceOrder = left.source.localeCompare(right.source);

        return sourceOrder || (left.scope === 'last24h' ? -1 : 1)
    })
}

/**
 * @summary Composes the contributing capabilities into the one the caller may trust.
 *
 * Fail-honest and deliberately pessimistic: `wired` requires unanimity. Any contributor that is
 * not wired downgrades the composite and names itself in the reason, because "we saw everything"
 * and "we saw what we could" are different claims and only one of them is true here. Confidence
 * follows the same rule — the composite is never more confident than its weakest contributor.
 *
 * @param {Object[]} capabilities Contributing adapter capabilities.
 * @param {String} capturedAt ISO capture stamp.
 * @returns {Object} `{source, state, confidence, capturedAt, reason}`
 * @private
 */
function composeCapability(capabilities, capturedAt) {
    const
        blind = capabilities.filter(capability => capability?.state !== 'wired'),
        // each contributor's own capability, by the slot this composer asked: what a contributor
        // observed (a producer's high-water time, its coverage, its retained window) survives the
        // composition instead of being replaced by this read's clock
        slots = Object.fromEntries(capabilities.filter(capability => capability?.slot).map(capability => [capability.slot, capability]));

    if (blind.length === 0) {
        return {
            source    : FLEET_COCKPIT_SOURCES.activity,
            state     : 'wired',
            confidence: 'observed',
            capturedAt,
            reason    : null,
            slots
        }
    }

    // Name every blind contributor, not just the first: an operator debugging a partial feed needs to
    // know which half is missing, and a single-source reason invites fixing the wrong adapter.
    //
    // Attribution is by SLOT — what this composer asked — not by `capability.source`, which is the
    // adapter's claim about itself. A contributor that mislabels its source would otherwise send the
    // operator to a healthy adapter, and the one surface that exists to be trusted when things break
    // must not be forgeable by the thing that broke.
    //
    // The COMPOSITE is what an operator reads, so the composite is what must be capped. Capping each
    // part and then joining them bounds nothing: two blind slots at 200 each, plus prefixes and the
    // separator, reached ~430 through a guard whose whole purpose was that one failure cannot flood
    // the pane. A bound on the inputs is not a bound on the result.
    const reason = capText(
        blind
            .map(capability => `${capability?.slot ?? 'unknown slot'}: ${redactReason(capability?.reason ?? capability?.state ?? 'unavailable')}`)
            .join('; '),
        FLEET_ACTIVITY_REASON_MAX
    );

    return {
        source    : FLEET_COCKPIT_SOURCES.activity,
        // `not-wired` only when NOTHING could be read — otherwise the feed genuinely carries partial
        // truth and `degraded` is the honest word for it. Collapsing both into one state would tell a
        // caller with half a feed the same thing it tells one with none.
        state     : blind.length === capabilities.length ? 'not-wired' : 'degraded',
        confidence: 'none',
        capturedAt,
        reason,
        slots
    }
}

/**
 * @summary The A2A lane source as one lane observation shows it. It is `wired` only at the team breadth
 * {@link FLEET_LANE_OBSERVER} asks for. A narrower policy still answers the viewer's own mail and its granted
 * inboxes', so those claims fold, but a seat without one there may hold a lane, and the reason says why.
 * @param {Object} observed The lane observation's slot contribution.
 * @param {String} capturedAt ISO capture stamp.
 * @returns {Object} `{source, state, confidence, reason, capturedAt, scanned, policy}`; `policy` is null when the
 *     read did not answer.
 * @private
 */
function laneObservationCapability({a2a, capability, scanned}, capturedAt) {
    const
        policy = capability.state === 'wired' ? a2a?.observation?.policy ?? null : null,
        base   = {source: FLEET_COCKPIT_SOURCES.a2a, capturedAt: capability.capturedAt ?? capturedAt, policy, scanned: scanned ?? null};

    if (!policy) {
        return {...base, state: 'degraded', confidence: 'none', reason: capText(`the lane observer read failed: ${redactReason(capability.reason ?? capability.state)}`, FLEET_ACTIVITY_REASON_MAX)}
    }

    return policy === 'team'
        ? {...base, state: 'wired', confidence: 'observed', reason: null}
        : {...base, state: 'degraded', confidence: 'none', reason: `the '${policy}' sharing policy shows other seats' broadcasts only through inbox grants`}
}

/**
 * @summary The forge lane source as one PR/lane read answered it: the lane facts read over every issue, under
 * their own state, which a stale open-work producer does not touch. A read that answered no lane facts (it failed,
 * or a plane predates them) is degraded and lends none.
 * @param {Object} read The PR/lane slot contribution.
 * @param {String} capturedAt ISO capture stamp.
 * @returns {{assignments: Object[], capability: Object, claims: Object[]}}
 * @private
 */
function forgeLaneState({capability, lanes}, capturedAt) {
    const
        valid = (lanes?.state === 'wired' || lanes?.state === 'degraded') && Array.isArray(lanes.claims) && Array.isArray(lanes.assignments),
        base  = {source: FLEET_COCKPIT_SOURCES.commentLane, capturedAt: capability.capturedAt ?? capturedAt};

    if (!valid) {
        return {
            assignments: [],
            capability : {...base, state: 'degraded', confidence: 'none', reason: capability.state === 'wired'
                ? 'the PR/lane read answered no lane facts'
                : capText(`the PR/lane read is ${capability.state}: ${redactReason(capability.reason ?? capability.state)}`, FLEET_ACTIVITY_REASON_MAX)},
            claims     : []
        }
    }

    return {
        assignments: lanes.assignments,
        capability : {...base, state: lanes.state, confidence: lanes.state === 'wired' ? 'observed' : 'none',
            reason: lanes.state === 'wired' ? null : redactReason(lanes.reason ?? 'partial read')},
        claims     : lanes.claims
    }
}

/**
 * @summary Normalizes one GitLab lane read into the held lane snapshot shape, redacting and bounding
 * capability reasons and containing sync/async throws so a GitLab outage never degrades `fleetActivity`.
 * @param {Function} readGitLabLanes
 * @param {String}   capturedAt ISO capture stamp.
 * @returns {Promise<Object|null>}
 * @private
 */
async function readGitLabSlot(readGitLabLanes, capturedAt) {
    let result;

    try {
        result = await readGitLabLanes()
    } catch (error) {
        return {
            assignments: [],
            capability : {
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
                state     : 'degraded',
                confidence: 'none',
                capturedAt,
                reason    : capText(`the GitLab lane read failed: ${redactReason(error)}`, FLEET_ACTIVITY_REASON_MAX)
            },
            claims: []
        }
    }

    if (result === null || result === undefined) {
        return null
    }

    const
        valid = (result?.capability?.state === 'wired' || result?.capability?.state === 'degraded') &&
            Array.isArray(result.claims) && Array.isArray(result.assignments),
        base  = {source: FLEET_COCKPIT_SOURCES.gitlabCommentLane, capturedAt: result?.capability?.capturedAt ?? capturedAt};

    if (!valid) {
        return {
            assignments: [],
            capability : {...base, state: 'degraded', confidence: 'none', reason: 'the GitLab lane read answered no lane facts'},
            claims     : []
        }
    }

    const
        state     = result.capability.state,
        boundSeat = capability => {
            const seatValid = capability?.state === 'wired' || capability?.state === 'degraded';

            return {
                source    : FLEET_COCKPIT_SOURCES.gitlabCommentLane,
                state     : seatValid ? capability.state : 'degraded',
                confidence: capability?.state === 'wired' ? 'observed' : 'none',
                capturedAt: capability?.capturedAt ?? base.capturedAt,
                reason    : capability?.state === 'wired' ? null : redactReason(capability?.reason ?? 'partial read')
            }
        },
        seats = result.seats && typeof result.seats === 'object' && !Array.isArray(result.seats)
            ? Object.fromEntries(Object.entries(result.seats).map(([id, cap]) => [id, boundSeat(cap)]))
            : null;

    return {
        assignments: result.assignments,
        capability : {
            ...base,
            state,
            confidence: state === 'wired' ? 'observed' : 'none',
            reason    : state === 'wired' ? null : redactReason(result.capability.reason ?? 'partial read')
        },
        claims: result.claims,
        ...(seats ? {seats} : {})
    }
}

/**
 * @summary A seat's lane outlives the page it was read from: each seat's newest claim or release
 * (`claim-corrected`), folded forward from every lane observation under one admission. A claim leaves
 * only when its seat sends a newer claim or a release, never because newer mail pushed it off the
 * page. The admission is the observation's `admissionKey`, which the mailbox derives from the viewer,
 * plane, scope, policy and grants: when it changes, every retained claim retires, because a narrower
 * admission must not lend what only a broader one showed. With a `{load, save}` store the record
 * survives a restart, for the mailbox source it was read from, and lends nothing until an observation
 * under its admission arrives. A saved record this process cannot read (a throwing load, or a parsed
 * value that is not `{source, viewerIdentity, admissionKey?, seats}`) stays out of this process and is
 * never overwritten.
 * @param {Object|null} store
 * @param {String|null} source The admitted mailbox's identity, saved with the record.
 * @returns {{fold: Function, entriesFor: Function}}
 * @private
 */
function createLaneRecord(store, source) {
    let viewer    = null,
        admission = null,
        seats     = new Map(),
        writable  = Boolean(store);

    try {
        const saved = store?.load() ?? null;

        if (saved !== null) {
            if (typeof saved.source !== 'string' || typeof saved.viewerIdentity !== 'string' || !Array.isArray(saved.seats) ||
                (saved.admissionKey !== undefined && typeof saved.admissionKey !== 'string')) {
                throw new TypeError('not a {source, viewerIdentity, admissionKey?, seats} record')
            }

            if (saved.source === source) {
                viewer    = saved.viewerIdentity;
                // a record saved before admissions were kept names none, so no observation can lend it
                admission = saved.admissionKey ?? null;
                seats     = new Map(saved.seats)
            }
        }
    } catch (error) {
        writable = false;
        console.warn('[fleetActivityComposer] the saved lane record is unreadable; lanes stay in memory:', error?.message ?? error)
    }

    return {
        fold(viewerIdentity, {a2a, capability, events} = {}) {
            const admissionKey = a2a?.observation?.admissionKey;

            if (capability?.state !== 'wired' || typeof admissionKey !== 'string') return;

            let changed = viewer !== viewerIdentity || admission !== admissionKey;

            if (changed) {
                viewer    = viewerIdentity;
                admission = admissionKey;
                seats     = new Map()
            }

            for (const {agentId, occurredAt, payload} of (Array.isArray(events) ? events : []).filter(Boolean)) {
                const collisionTag = payload?.collisionTag,
                      at           = Date.parse(occurredAt),
                      previous     = seats.get(agentId);

                if ((collisionTag !== 'lane-claim' && collisionTag !== 'claim-corrected') ||
                    typeof agentId !== 'string' || !agentId || !Number.isFinite(at)) {
                    continue
                }

                // an older claim or release displaces nothing
                if (previous && at <= Date.parse(previous.occurredAt)) {
                    continue
                }

                seats.set(agentId, {collisionTag, occurredAt, messageId: payload.messageId ?? null, subject: payload.subject ?? null});
                changed = true
            }

            if (changed && writable) {
                try {
                    store.save({source, viewerIdentity: viewer, admissionKey: admission, seats: [...seats]})
                } catch (error) {
                    console.warn('[fleetActivityComposer] the lane record was not saved:', error?.message ?? error)
                }
            }
        },

        // releases too: a release newer than a seat's forge claim ends that lane as well
        entriesFor(viewerIdentity, admissionKey) {
            return viewerIdentity !== viewer || typeof admissionKey !== 'string' || admissionKey !== admission ? [] : [...seats]
                .filter(([, seat]) => seat?.collisionTag === 'lane-claim' || seat?.collisionTag === 'claim-corrected')
                .map(([agentId, {collisionTag, messageId, occurredAt, subject}]) => ({agentId, collisionTag, messageId, occurredAt, subject}))
        }
    }
}

/**
 * @summary Builds the injectable activity read-source the bridge consumes.
 *
 * @param {Object}   options={}
 * @param {Function} options.readA2ASnapshot `params => Promise<{capability, events}>` — the A2A
 *   adapter's read path, already bound to its own injected `listMessages`.
 * @param {Function} options.readPrLaneSnapshot `params => Promise<{capability, events}>` — the
 *   PR/lane adapter's read path. The adapter itself is a pure builder over already-read facts, so
 *   the caller owns the reading and this composer never reaches for GitHub or the graph directly.
 * @param {Function} [options.readRotationSnapshot] `params => Promise<{capability, events}>` — the session
 *   rotation slot ({@link module:ai/services/fleet/fleetRotationActivityAdapter}). A Fleet that reads no wake
 *   routes has no rotations to see, so without this reader the slot is not composed rather than composed blind.
 * @param {Function} [options.readGitLabLanes] `() => Promise<{capability, claims, assignments, seats?}|null>` —
 *   the GitLab forge lane reader ({@link module:ai/services/fleet/gitlabLaneReader}), polled at most once per
 *   {@link FLEET_LANE_OBSERVATION_INTERVAL} on live reads.
 * @param {Function} [options.readGitLabActivitySnapshot] `params => Promise<{capability, events}|null>` — the
 *   GitLab merge-request and issue activity slot ({@link module:ai/services/fleet/gitlabActivityReader}). Returning
 *   `null` when no GitLab seats are registered omits the slot with zero network I/O.
 * @param {Number}   [options.limit=DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT] Default event bound, and the lane observation's page.
 * @param {Function} [options.resolveViewerIdentity] Server-bound mailbox viewer at each call; absent disables the lanes.
 * @param {Object}   [options.laneClaimStore] `{load, save}` for the per-seat lane record; absent keeps it in memory.
 * @param {String}   [options.laneClaimSource] The admitted mailbox's identity, required with a store:
 *   a saved record is only read back against the source it was read from.
 * @param {Function} [options.now] `() → epoch ms`.
 * @returns {{readActivitySnapshot: Function, readHeldLaneSnapshot: Function}} The activity read and the lanes it left.
 * @throws {TypeError} When a reader is missing — an unreadable half must be an explicit degraded
 *   capability from a real adapter, never a composer quietly composing one contributor and calling
 *   the result the fleet's activity — or when a lane store arrives without its source.
 */
export function createFleetActivityReadSource({readA2ASnapshot, readPrLaneSnapshot, readRotationSnapshot = null, readGitLabLanes = null, readGitLabActivitySnapshot = null, resolveViewerIdentity = () => null, limit = DEFAULT_FLEET_ACTIVITY_EVENT_LIMIT, laneClaimStore = null, laneClaimSource = null, now = () => Date.now()} = {}) {
    if (typeof readA2ASnapshot !== 'function' || typeof readPrLaneSnapshot !== 'function') {
        throw new TypeError('[fleetActivityComposer] readA2ASnapshot and readPrLaneSnapshot must be injected')
    }

    if (laneClaimStore && (typeof laneClaimSource !== 'string' || !laneClaimSource)) {
        throw new TypeError('[fleetActivityComposer] a laneClaimStore needs the laneClaimSource its record belongs to')
    }

    // The configured bound is validated where the readers are, and for the same reason: a wrong one is
    // a defect to surface, not a value to repair. `normalizeBound` guarded the CALLER's limit and then
    // handed a misconfigured `-1` straight to the adapters as the fallback for every refused request —
    // the guard against an unbounded read, unbounding the read itself. Failing at construction refuses
    // it once, loudly, instead of silently on every subsequent call.
    if (!Number.isInteger(limit) || limit < 1 || limit > FLEET_ACTIVITY_BOUND_MAX) {
        throw new TypeError(`[fleetActivityComposer] limit must be an integer between 1 and ${FLEET_ACTIVITY_BOUND_MAX}; received ${limit}`)
    }

    const slots = [
        {read: readA2ASnapshot,    slot: FLEET_ACTIVITY_SLOTS.a2a},
        {read: readPrLaneSnapshot, slot: FLEET_ACTIVITY_SLOTS.prLane},
        ...(typeof readRotationSnapshot === 'function' ? [{read: readRotationSnapshot, slot: FLEET_ACTIVITY_SLOTS.rotation}] : []),
        ...(typeof readGitLabActivitySnapshot === 'function' ? [{read: readGitLabActivitySnapshot, slot: FLEET_ACTIVITY_SLOTS.gitlab}] : [])
    ];

    const lanes = createLaneRecord(laneClaimStore, laneClaimSource);

    let observation       = null,
        observationAsked  = -Infinity,
        observationViewer = null,
        newestObservation = 0,
        forge             = null,
        newestForgeRead   = 0,
        gitlab            = null,
        gitlabAsked       = -Infinity,
        newestGitlabRead  = 0;

    return {
        /**
         * @summary The lanes the newest reads left, without I/O, only for the viewer they were observed for. Retained
         * claims are lent only under the newest observation's admission, so a failed observation lends none.
         * @returns {Object|null} `{a2a: {capability, entries}, forge: {assignments, capability, claims}|null, gitlab?: Object}`:
         * the A2A lane source with each seat's newest claim or release, the GitHub forge's lane facts, and the GitLab
         * forge's lane facts when read. Null before a lane observation for this viewer.
         */
        readHeldLaneSnapshot() {
            const viewerIdentity = resolveViewerIdentity();

            if (!viewerIdentity || observation?.viewerIdentity !== viewerIdentity) {
                return null
            }

            return structuredClone({
                a2a: {capability: observation.capability, entries: lanes.entriesFor(viewerIdentity, observation.admissionKey)},
                forge,
                ...(gitlab ? {gitlab} : {})
            })
        },

        /**
         * @summary Read the requested slots. A live read also observes the lanes once a minute, under the
         * composer's own selector: the caller's page and observer never feed the lane record.
         * @param {Object} params Activity selection and paging.
         * @returns {Promise<Object>} The bounded snapshot, with optional `a2a` admission, canonical page
         * and continuation. A mixed cut rereads its source page through `slots: ['a2a']` before advancing.
         */
        async readActivitySnapshot(params = {}) {
            const
                capturedAt     = new Date(now()).toISOString(),
                bound          = normalizeBound(params.limit, limit),
                offset         = normalizeOffset(params.offset),
                selected       = selectSlots(params.slots, slots),
                live           = offset === 0,
                asks           = slot => live && selected.some(chosen => chosen.slot === slot),
                viewerIdentity = asks(FLEET_ACTIVITY_SLOTS.a2a) ? resolveViewerIdentity() : null,
                // an observation still in flight counts as asked, so concurrent first reads ask once
                observes       = Boolean(viewerIdentity) &&
                    (observationViewer !== viewerIdentity || now() - observationAsked >= FLEET_LANE_OBSERVATION_INTERVAL),
                laneRead       = observes ? ++newestObservation : null,
                forgeRead      = asks(FLEET_ACTIVITY_SLOTS.prLane) ? ++newestForgeRead : null,
                readsGitLab    = asks(FLEET_ACTIVITY_SLOTS.prLane) && typeof readGitLabLanes === 'function' &&
                    now() - gitlabAsked >= FLEET_LANE_OBSERVATION_INTERVAL,
                gitlabRead     = readsGitLab ? ++newestGitlabRead : null;

            if (observes) {
                observationAsked  = now();
                observationViewer = viewerIdentity
            }

            if (readsGitLab) {
                gitlabAsked = now()
            }

            // Every asked slot is read even when one is expected to fail: a contributor that cannot
            // read must return its OWN degraded capability, and short-circuiting would replace
            // that adapter's stated reason with the composer's guess about it. A caller's
            // `slots` is a question about lanes, not a skip of a failing one.
            const [rawContributions, observed, gitlabObserved] = await Promise.all([
                Promise.all(selected.map(({read, slot}) => readSlot(read, slot, {...params, limit: bound, offset}, capturedAt))),
                observes ? readSlot(readA2ASnapshot, FLEET_ACTIVITY_SLOTS.a2a, {observer: {...FLEET_LANE_OBSERVER}, limit}, capturedAt) : null,
                readsGitLab ? readGitLabSlot(readGitLabLanes, capturedAt) : null
            ]);

            const contributions = rawContributions.filter(Boolean);

            // a late answer never replaces a newer one
            if (observed && laneRead === newestObservation) {
                const capability = laneObservationCapability(observed, capturedAt);

                lanes.fold(viewerIdentity, observed);
                observation = {viewerIdentity, capability, admissionKey: capability.policy ? observed.a2a.observation.admissionKey ?? null : null}
            }

            if (forgeRead !== null && forgeRead === newestForgeRead) {
                forge = forgeLaneState(contributions.find(({capability}) => capability.slot === FLEET_ACTIVITY_SLOTS.prLane), capturedAt)
            }

            if (gitlabRead !== null && gitlabRead === newestGitlabRead) {
                gitlab = gitlabObserved
            }

            const events             = boundEvents(contributions.flatMap(contribution => contribution.events), bound),
                  a2a                = contributions.find(contribution => contribution.a2a),
                  visible            = new Set(events.map(event => event.eventId)),
                  omitted            = a2a?.events.some(event => !visible.has(event.eventId)),
                  continuationOffset = omitted ? a2a.a2a.page.offset : a2a?.a2a.page.nextOffset;

            return {
                capability: composeCapability(contributions.map(contribution => contribution.capability), capturedAt),
                counts    : composeCounts(contributions),
                events,
                ...(a2a ? {a2a: {...a2a.a2a, continuation: continuationOffset === null
                    ? null : {slots: [FLEET_ACTIVITY_SLOTS.a2a], offset: continuationOffset}}} : {})
            }
        }
    }
}
