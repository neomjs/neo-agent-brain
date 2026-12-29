import Base                                                 from 'neo.mjs/src/core/Base.mjs';
import {compareBrainRevisionsWithFetch}                     from '../shared/runtimeRevisionSkew.mjs';
import {projectRuntimeRevision}                             from '../shared/projectRuntimeRevision.mjs';
import {throttleStateFromCapacity, withPoolWindows}         from './capacityThrottleState.mjs';
import {participationOf, presenceIdentityForAgent, sleepOf} from './fleetPresenceStateAdapter.mjs';
import {UPDATE_COMPONENTS}                                  from './openWorkWakeMessage.mjs';

const HOUR = 3600000, DAY = 24 * HOUR, SHA = /^[0-9a-f]{40}$/, MESSAGE = /^MESSAGE:[\w-]{1,100}$/;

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
        local.has(row.identity) && participationOf(row).status === 'active' && !row.suspended &&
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
        className     : 'Neo.ai.services.fleet.DeploymentUpdateService',
        admitWake     : null,
        compare       : compareBrainRevisionsWithFetch,
        isEnabled     : null,
        listAgents    : null,
        now           : Date.now,
        readDelivery  : null,
        readDeployment: null,
        readGeneration: null,
        readPresence  : null,
        store         : null
    }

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
            console.warn('[fleet] deployment reminder observation or persistence failed')
        }).finally(() => { this.flight = null })
    }

    /** @summary Prevent further submissions and drain any admission already in progress. */
    async stop() {
        this.stopped = true;
        await this.flight
    }

    /**
     * @summary Check the verified package against dev. A changed, still-behind revision starts a new clock
     * only after proving both its lineage and forward progress from the last baseline.
     * @param {String} component
     * @param {Object} snapshot
     * @param {Object} prior
     * @param {Number} now
     * @returns {Promise<Object|null>}
     */
    async measure(component, snapshot, prior, now) {
        const product = component === 'fm-product',
              repo    = product ? 'neomjs/neo-agent-institution' : 'neomjs/neo-agent-brain',
              host    = component.startsWith('fm-'),
              plane   = host ? null : planeReading(snapshot, component, now),
              head    = host ? this.readGeneration()?.identity?.[product ? 0 : 1] : plane?.revision;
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
        state.reason = updates.length ? await this.remind(state, updates, now) : state.notice ? 'awaiting-fresh-reading' : null;
        this.store.save(state)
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
                      result = report?.deliveryReadable && report.messages?.[prior.messageId];
                if (result?.state === 'delivered') {
                    const at = Date.parse(result.at);
                    prior.deliveredAt = at >= prior.sentAt && at <= now ? at : now
                } else if (result?.state === 'failed') {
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
            const to = handoff ? seats.find(seat => seat !== prior.to) : seats.includes(prior?.to) ? prior.to : seats[0];
            if (!to) return 'no-eligible-seat';
            state.notice = {
                episode  : prior?.episode ?? new Date(now).toISOString(),
                reminder : prior ? prior.reminder + (handoff ? 0 : 1) : 0,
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
