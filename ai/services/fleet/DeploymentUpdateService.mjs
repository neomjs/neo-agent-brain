import Base                                                 from 'neo.mjs/src/core/Base.mjs';
import {compareBrainRevisionsWithFetch}                     from '../shared/runtimeRevisionSkew.mjs';
import {projectRuntimeRevision}                             from '../shared/projectRuntimeRevision.mjs';
import {throttleStateFromCapacity, withPoolWindows}         from './capacityThrottleState.mjs';
import {participationOf, presenceIdentityForAgent, sleepOf} from './fleetPresenceStateAdapter.mjs';
import {UPDATE_COMPONENTS}                                  from './openWorkWakeMessage.mjs';
import {isReservedRoutineSeat}                              from './openWorkHolder.mjs';
import {pickRotationSeat}                                   from './openWorkWakes.mjs';

const HOUR = 3600000, DAY = 24 * HOUR, SHA = /^[0-9a-f]{40}$/, MESSAGE = /^MESSAGE:[\w-]{1,100}$/;
/** @summary Host processes measured by the commit each recorded at its own start, not by a package receipt. */
const HOST_PROCESS_COMPONENTS = new Set(['wake-receiver', 'host-edge']);

/**
 * @summary Treat a missing observation as unknown, independently of other live components.
 * @param {Function} read
 * @returns {Promise<*>}
 */
async function observeOrNull(read) {
    try { return await read() } catch { return null }
}

/**
 * @summary Only current measurements can start or clear a clock. A later commit on dev cannot restart one.
 * @param {Object} snapshot Deployment read model, already graded by the plane.
 * @param {String} component
 * @param {Number} now
 * @returns {Object|null}
 */
function planeReading(snapshot, component, now) {
    const fresh = time => Number.isFinite(time) && time <= now && now - time < HOUR;
    if (snapshot?.state !== 'ok' || !fresh(snapshot.generatedAt) || snapshot.ageMs < 0 || snapshot.ageMs >= HOUR) return null;

    const row = snapshot.services?.find(item => item.serviceKey === component),
          lag = projectRuntimeRevision(row?.runtimeRevision);
    return row?.status === 'available' && fresh(row.observedAt) && lag?.behindBy != null && fresh(Date.parse(lag.checkedAt))
        ? {revision: lag.revision.toLowerCase(), behindBy: lag.behindBy} : null
}

/**
 * @summary Intersect locally managed seats with fresh presence, wake route, participation, sleep and quota.
 * @param {Object[]} agents
 * @param {Object} presence
 * @param {Number} now
 * @returns {String[]} Stable order across host restarts.
 */
function eligibleSeats(agents, presence, now) {
    const local = new Set(agents.filter(agent => !agent.suspended && agent.enabled !== false && !agent.disabled).map(presenceIdentityForAgent));
    return (presence?.agents ?? []).filter(row =>
        local.has(row.identity) && !isReservedRoutineSeat(row.identity) && participationOf(row).status === 'active' && !row.suspended &&
        ['online', 'idle'].includes(row.state) && row.wake?.state === 'reachable' && !sleepOf(row, presence.asleep, row.identity) &&
        throttleStateFromCapacity(withPoolWindows(row.capacity, presence.pools?.[row.capacity?.poolKey]), now) !== 'rate-limited'
    ).map(row => row.identity).sort()
}

/**
 * @class Neo.ai.services.fleet.DeploymentUpdateService
 * @extends Neo.core.Base
 * @summary One local Fleet observer. The host owns the clocks and intended recipient across chat, plane and host
 * restarts. Only verified running versions settle drift. The plane owns admission and delivery, never activation.
 */
class DeploymentUpdateService extends Base {
    static config = {
        /** @member {String} className='Neo.ai.services.fleet.DeploymentUpdateService' */
        className: 'Neo.ai.services.fleet.DeploymentUpdateService',
        /** @member {Function} admitWake Submit a bounded observation to the verified operator plane. */
        admitWake: null,
        /** @member {Function} compare Compare two public revisions on the owning repository. */
        compare: compareBrainRevisionsWithFetch,
        /** @member {Function} isEnabled Read the live open-work wake switch before each send. */
        isEnabled: null,
        /** @member {Function} listAgents Locally managed seats from the host registry. */
        listAgents: null,
        /** @member {Function} now Clock in epoch milliseconds. */
        now: Date.now,
        /** @member {Function} readDelivery Read dispatch and recipient-read evidence by message id. */
        readDelivery: null,
        /** @member {Function} readDeployment Project the current plane snapshot. */
        readDeployment: null,
        /** @member {Function} readGeneration Read the package verified by this Fleet process. */
        readGeneration: null,
        /** @member {Function} readProcessStart Read the commit a host process recorded at its start; null answers unknown. */
        readProcessStart: component => null,
        /** @member {Function} readPresence Read the current verbose roster with capacity and sleep. */
        readPresence: null,
        /** @member {Object} store Atomic host ledger with synchronous load and fsynced save. */
        store: null,
        /** @member {Function} warn Report a change in delivery or admission blockers to the host log. */
        warn: message => console.warn(message)
    }

    /** @member {Promise|null} flight The current observation joined by concurrent pulses and shutdown. */
    flight = null
    /** @member {Number} nextRead Earliest next observation, in epoch milliseconds. */
    nextRead = 0
    /** @member {Boolean} stopped Prevent new submissions while the plane drains. */
    stopped = false

    /**
     * @summary Join a running observation. Contain failed reads or writes inside this advisory.
     * @returns {Promise|undefined}
     */
    pulse() {
        if (this.flight) return this.flight;
        const now = this.now();
        if (this.stopped || !this.isEnabled() || now < this.nextRead) return;
        this.nextRead = now + HOUR;
        return this.flight = this.observe(now).catch(() => {
            this.warn('[fleet] deployment reminder observation or persistence failed')
        }).finally(() => { this.flight = null })
    }

    /** @summary Prevent further submissions and drain any admission already in progress. */
    async stop() {
        this.stopped = true;
        await this.flight
    }

    /**
     * @summary Check one component's running commit against dev. A package component is read from the
     * verified package or a fresh plane reading; a host process (`wake-receiver`, `host-edge`) from the
     * commit it recorded at its own start, unknown when that record is absent or its process is gone.
     * A changed, still-behind revision starts a new clock only after proving both its lineage and
     * forward progress from the last baseline.
     * @param {String} component
     * @param {Object} snapshot
     * @param {Object} prior
     * @param {Number} now
     * @returns {Promise<Object|null>}
     */
    async measure(component, snapshot, prior, now) {
        const product   = component === 'fm-product',
              repo      = product ? 'neomjs/neo-agent-institution' : 'neomjs/neo-agent-brain',
              process   = HOST_PROCESS_COMPONENTS.has(component),
              host      = process || component.startsWith('fm-'),
              plane     = host ? null : planeReading(snapshot, component, now),
              head      = process ? this.readProcessStart(component)
                  : host ? this.readGeneration()?.identity?.[product ? 0 : 1] : plane?.revision;
        if (typeof head !== 'string' || !SHA.test(head)) return null;

        const changed  = prior && prior.revision !== head;
        let   behindBy = plane?.behindBy;
        if (host || changed) {
            const result = await this.compare({repo, base: 'dev', head});
            if (result?.status !== (result?.behind_by === 0 ? 'identical' : 'behind') ||
                !Number.isSafeInteger(result.behind_by) || result.behind_by < 0) return null;
            behindBy = result.behind_by
        }
        if (!behindBy) return {revision: head, behindBy};
        if (changed) {
            const step = await this.compare({repo, base: prior.revision, head});
            if (step?.status === 'behind' && step.ahead_by === 0 && step.behind_by > 0) {
                return {revision: head, behindBy, since: prior.since, rollback: true}
            }
            if (step?.status !== 'ahead' || step.behind_by !== 0 || !(step.ahead_by > 0)) return null
        }
        return {revision: head, behindBy, since: changed || !prior ? now : prior.since}
    }

    /**
     * @summary Retain only the current readings, unsettled clocks and one bounded reminder record.
     * @param {Number} now
     */
    async observe(now) {
        const state = this.store.load() ?? {version: 1, clocks: {}, notice: null};
        if (state.version !== 1 || !state.clocks || !Object.hasOwn(state, 'notice')) throw new Error('Unrecognized update ledger');
        if (now < state.checkedAt + HOUR) {
            this.nextRead = state.checkedAt + HOUR;
            return
        }

        const snapshot = await observeOrNull(() => this.readDeployment()),
              readings = await Promise.all(UPDATE_COMPONENTS.map(component =>
                  this.measure(component, snapshot, state.clocks[component], now).catch(() => null))),
              updates = [];
        state.checkedAt = now;
        state.readings = {orchestrator: null, 'fleet-server': null, 'fm-slot-pending': null};
        UPDATE_COMPONENTS.forEach((component, index) => {
            const reading = state.readings[component] = readings[index];
            if (!reading) return;
            const {revision, behindBy, since} = reading;
            if (behindBy === 0) return delete state.clocks[component];
            if (!reading.rollback) state.clocks[component] = {revision, since};
            if (now - since >= DAY) updates.push({component, revision, behindBy, ageHours: Math.floor((now - since) / HOUR)})
        });

        if (this.stopped || !this.isEnabled()) return;
        if (state.notice && !state.notice.members.some(({component, since}) => state.clocks[component]?.since === since)) {
            state.notice = null
        }
        const previous = state.reason;
        state.reason = updates.length ? await this.remind(state, updates, now) : state.notice ? 'awaiting-fresh-reading' : null;
        this.store.save(state)
        if (state.reason && state.reason !== previous) {
            this.warn(`[fleet] deployment reminder held (${state.reason}). Check deployment-update-episode.json and live versions.`)
        }
    }

    /**
     * @summary Keep an unanswered admission pinned. Only confirmed delivery opens the next daily reminder,
     * and only a positive failure allows one handoff. Persist each attempt before the plane can accept it.
     * @param {Object} state
     * @param {Object[]} updates
     * @param {Number} now
     * @returns {Promise<String|null>} The outstanding blocker, if any.
     */
    async remind(state, updates, now) {
        const prior   = state.notice;
        let   handoff = false;
        if (prior?.messageId) {
            if (!prior.deliveredAt) {
                const report = await observeOrNull(() => this.readDelivery([prior.messageId])),
                      result = report?.messages?.[prior.messageId],
                      read   = Date.parse(result?.readAt),
                      sent   = report?.deliveryReadable && result?.state === 'delivered',
                      times  = [read, sent ? Date.parse(result.at) : NaN].filter(at => at >= prior.sentAt && at <= now);
                if (sent || times.length) {
                    prior.deliveredAt = times.length ? Math.min(...times) : now
                } else if (report?.deliveryReadable && result?.state === 'failed') {
                    if (prior.handedOff) return 'handoff-failed';
                    handoff = true
                } else return 'delivery-unknown'
            }
            if (now - (prior.deliveredAt ?? prior.sentAt) < DAY) return null
        } else if (prior?.attempts >= 5) return 'attempt-limit';

        const presence = await observeOrNull(() => this.readPresence()),
              seats    = eligibleSeats(this.listAgents(), presence, now);
        if (this.stopped || !this.isEnabled()) return 'disabled';
        if (!prior || prior.messageId) {
            const episode  = prior?.episode ?? new Date(now).toISOString(),
                  reminder = prior ? prior.reminder + (handoff ? 0 : 1) : 0,
                  to       = !handoff && seats.includes(prior?.to) ? prior.to : pickRotationSeat(
                      {head: episode, number: reminder}, 'deployment-update', seats, () => 'reachable', handoff ? [prior.to] : []
                  );
            if (!to) return 'no-eligible-seat';
            state.notice = {
                episode, reminder,
                members  : updates.map(({component}) => ({component, since: state.clocks[component].since})),
                handedOff: handoff || Boolean(prior?.handedOff),
                attempts : 0, to
            }
        }
        const notice = state.notice, {to, episode, reminder} = notice;
        if (!seats.includes(to)) return 'recipient-unavailable';
        notice.attempts++;
        state.reason = 'admission-unconfirmed';
        this.store.save(state);
        try {
            const receipt = await this.admitWake({repo: null, number: null, head: null, kind: 'deployment-update', episode, reminder, to, updates});
            if (receipt?.status === 'sent' && MESSAGE.test(receipt.messageId) && Number.isFinite(Date.parse(receipt.sentAt))) {
                notice.messageId = receipt.messageId;
                notice.sentAt = Date.parse(receipt.sentAt);
                return null
            }
        } catch { /* The plane may have accepted the send before the answer was lost. */ }
        return 'admission-unconfirmed'
    }
}

export default Neo.setupClass(DeploymentUpdateService);
