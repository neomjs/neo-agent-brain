import fs       from 'node:fs';
import path     from 'node:path';
import Base     from 'neo.mjs/src/core/Base.mjs';
import AiConfig from '../../../config.mjs';

/**
 * @module ai/daemons/orchestrator/services/IdentityPublicationDefectService
 * @summary Episode-scoped P0 defect-note reconciler for sustained non-ready `identity-publication` state.
 *
 * Consumes the `identityPublication` observation projected from `mc-server`'s full healthcheck into
 * the orchestrator's deployment-state snapshot. Transient non-ready windows shorter than
 * `AiConfig.orchestrator.identityPublicationAlarm.graceWindowMs` stay quiet and clear once ready.
 * When `identity-publication` remains non-ready at or past the grace window, this service emits at
 * most one P0 (`priority: 'high'`) `defect-note:` naming the dependency, its bounded state code
 * (e.g. `publication-not-provisioned`, `membership-unknown`), and the plane id, persisting episode
 * state atomically under the orchestrator's state directory. Once a fresh ready observation lands,
 * it emits the matching `defect-note: [recovered]` carrying the identical fingerprint and closes the
 * episode so any later outage re-opens cleanly after its own grace window.
 */

/**
 * @summary Canonical dependency name reported in alarm and recovery defect notes.
 * @type {String}
 */
export const IDENTITY_PUBLICATION_DEPENDENCY_NAME = 'identity-publication';

/**
 * @summary State filename persisted inside the orchestrator's runtime data directory.
 * @type {String}
 */
export const IDENTITY_PUBLICATION_EPISODE_STATE_FILE = 'identity-publication-defect-episode.json';

/**
 * @summary Fallback plane label when the probe observation carries no observed `planeId` (never host config).
 * @type {String}
 */
export const UNOBSERVED_PLANE_ID = 'unobserved';

/**
 * @summary Resolves the observed plane identifier from the current probe or persisted episode, never host config.
 * @param {Object|null} observation Current `mc-server` probe observation.
 * @param {Object|null} episode Persisted episode state.
 * @returns {String}
 */
function resolveObservedPlaneId(observation, episode) {
    if (typeof observation?.planeId === 'string' && observation.planeId.trim()) {
        return observation.planeId.trim();
    }

    if (typeof episode?.planeId === 'string' && episode.planeId.trim()) {
        return episode.planeId.trim();
    }

    return UNOBSERVED_PLANE_ID;
}

/**
 * @summary Canonical concept tags attached to P0 identity-publication outage alarms.
 * @type {ReadonlyArray<String>}
 */
export const IDENTITY_PUBLICATION_DEFECT_TAGGED_CONCEPTS = Object.freeze([
    'defect-note',
    'p0',
    'identity-publication'
]);

/**
 * @summary Canonical concept tags attached to identity-publication recovery notes.
 * @type {ReadonlyArray<String>}
 */
export const IDENTITY_PUBLICATION_RECOVERY_TAGGED_CONCEPTS = Object.freeze([
    'defect-note',
    'identity-publication'
]);

/**
 * @summary Reconciles sustained non-ready `identity-publication` episodes into P0 mailbox defect notes.
 * @class Neo.ai.daemons.orchestrator.services.IdentityPublicationDefectService
 * @extends Neo.core.Base
 * @see ai/daemons/orchestrator/services/DiskPressureDefectService.mjs
 * @see ai/services/memory-core/helpers/defectObservationFold.mjs
 */
export class IdentityPublicationDefectService extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.orchestrator.services.IdentityPublicationDefectService'
         * @protected
         */
        className: 'Neo.ai.daemons.orchestrator.services.IdentityPublicationDefectService'
    }

    /**
     * Runtime state directory owning `identity-publication-defect-episode.json`.
     * @member {String|null} stateDir=null
     */
    stateDir = null
    /**
     * Live authority-lease predicate (`() => Boolean`), checked before publication, before temp-file
     * creation, and immediately before atomic state rename.
     * @member {Function|null} hasObservationWriteAuthority=null
     */
    hasObservationWriteAuthority = null
    /**
     * Mailbox publisher (`(note) => Promise<Object>`) injected by the composition root.
     * @member {Function|null} publishDefectNote=null
     */
    publishDefectNote = null
    /**
     * Clock seam (`() => Number`) for deterministic unit specs; defaults to `Date.now()`.
     * @member {Function|null} nowFn=null
     */
    nowFn = null

    /**
     * @summary Returns the current epoch timestamp in milliseconds.
     * @returns {Number}
     */
    now() {
        return typeof this.nowFn === 'function' ? this.nowFn() : Date.now();
    }

    /**
     * @summary Evaluates whether observation-write authority is currently held.
     * @param {Function|null} [authorityCheck=this.hasObservationWriteAuthority] Live authority oracle.
     * @returns {Boolean}
     */
    isAuthorityHeld(authorityCheck = this.hasObservationWriteAuthority) {
        return typeof authorityCheck === 'function' ? authorityCheck() === true : true;
    }

    /**
     * @summary Resolves the persisted state file path for the identity-publication defect episode.
     * @param {String|null} [stateDir=this.stateDir] Owning runtime state directory.
     * @returns {String}
     */
    getEpisodeStatePath(stateDir = this.stateDir) {
        if (typeof stateDir !== 'string' || !stateDir.trim()) {
            throw new TypeError('IdentityPublicationDefectService: a non-empty stateDir is required');
        }

        return path.join(stateDir, IDENTITY_PUBLICATION_EPISODE_STATE_FILE);
    }

    /**
     * @summary Reads the persisted episode state, defaulting to inactive/unpending when absent or malformed.
     * @param {Object} [options={}]
     * @param {String|null} [options.stateDir=this.stateDir] Owning runtime state directory.
     * @returns {Object}
     */
    readEpisodeState({stateDir = this.stateDir} = {}) {
        const statePath = this.getEpisodeStatePath(stateDir);

        try {
            const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
            if (parsed && typeof parsed === 'object' && typeof parsed.active === 'boolean') {
                if (parsed.active && (typeof parsed.noteCore !== 'string' || !parsed.noteCore.trim())) {
                    return {active: false, pendingSince: null};
                }

                return {
                    ...parsed,
                    pendingSince: Number.isFinite(parsed.pendingSince) ? parsed.pendingSince : null
                };
            }
        } catch {
            return {active: false, pendingSince: null};
        }

        return {active: false, pendingSince: null};
    }

    /**
     * @summary Atomically persists episode state, re-fencing authority before temp write and before rename.
     * @param {Object} state Episode state payload.
     * @param {Object} [options={}]
     * @param {String|null} [options.stateDir=this.stateDir] Owning runtime state directory.
     * @param {Function|null} [options.hasObservationWriteAuthority=this.hasObservationWriteAuthority] Authority oracle.
     * @returns {Boolean} True when persisted; false when fenced by authority loss.
     */
    writeEpisodeState(state, {
        stateDir = this.stateDir,
        hasObservationWriteAuthority = this.hasObservationWriteAuthority
    } = {}) {
        if (!this.isAuthorityHeld(hasObservationWriteAuthority)) {
            return false;
        }

        const statePath = this.getEpisodeStatePath(stateDir),
              tempPath  = `${statePath}.${process.pid}.${this.now()}.tmp`;

        fs.mkdirSync(path.dirname(statePath), {recursive: true});
        fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');

        if (!this.isAuthorityHeld(hasObservationWriteAuthority)) {
            fs.rmSync(tempPath, {force: true});
            return false;
        }

        fs.renameSync(tempPath, statePath);
        return true;
    }

    /**
     * @summary Composes the canonical P0 `defect-note:` payload for a sustained non-ready outage.
     * @param {Object} options
     * @param {String} options.stateCode Bounded identity-publication unavailability code.
     * @param {String} options.planeId Served plane identifier.
     * @param {Number} options.nonReadySince Epoch ms when the continuous non-ready window began.
     * @param {Number} options.elapsedMs Continuous non-ready duration in ms.
     * @param {Number} options.graceWindowMs Configured grace window in ms.
     * @returns {{noteCore: String, note: {subject: String, body: String, priority: String, wakeSuppressed: Boolean, taggedConcepts: String[]}}}
     */
    composeDefectNote({stateCode, planeId, nonReadySince, elapsedMs, graceWindowMs}) {
        const noteCore = `${IDENTITY_PUBLICATION_DEPENDENCY_NAME} broke non-ready on plane ${planeId} (${stateCode})`,
              subject  = `defect-note: ${noteCore}`,
              body     = [
                  'P0: sustained non-ready identity-publication dependency past grace window.',
                  `- dependency: ${IDENTITY_PUBLICATION_DEPENDENCY_NAME}`,
                  `- stateCode: ${stateCode}`,
                  `- planeId: ${planeId}`,
                  `- nonReadySince: ${new Date(nonReadySince).toISOString()}`,
                  `- elapsedMs: ${elapsedMs}`,
                  `- graceWindowMs: ${graceWindowMs}`,
                  '- impact: managed REQUEST_CHANGES and qualified family-history reads fail closed until identity-publication turns ready.'
              ].join('\n');

        return {
            noteCore,
            note: {
                subject,
                body,
                priority      : 'high',
                wakeSuppressed: false,
                taggedConcepts: [...IDENTITY_PUBLICATION_DEFECT_TAGGED_CONCEPTS]
            }
        };
    }

    /**
     * @summary Composes the matching `[recovered]` defect-note payload when `identity-publication` turns ready.
     * @param {Object} options
     * @param {String} options.noteCore Stable observation core captured when the episode opened.
     * @param {String} options.planeId Served plane identifier.
     * @param {String} options.previousStateCode State code recorded when the episode opened.
     * @param {Number} options.recoveredAt Epoch ms when ready was observed.
     * @returns {{subject: String, body: String, priority: String, wakeSuppressed: Boolean, taggedConcepts: String[]}}
     */
    composeRecoveryNote({noteCore, planeId, previousStateCode, recoveredAt}) {
        return {
            subject: `defect-note: [recovered] ${noteCore}`,
            body   : [
                'Identity publication dependency returned to ready.',
                `- dependency: ${IDENTITY_PUBLICATION_DEPENDENCY_NAME}`,
                `- previousStateCode: ${previousStateCode}`,
                `- planeId: ${planeId}`,
                `- recoveredAt: ${new Date(recoveredAt).toISOString()}`
            ].join('\n'),
            priority      : 'normal',
            wakeSuppressed: true,
            taggedConcepts: [...IDENTITY_PUBLICATION_RECOVERY_TAGGED_CONCEPTS]
        };
    }

    /**
     * @summary Advances the identity-publication defect episode state machine for one snapshot observation.
     * @param {Object} [options={}]
     * @param {Object|null} [options.observation=null] `{ready, state, code, planeId}` projected from `mc-server`.
     * @param {String|null} [options.stateDir=this.stateDir] Owning runtime state directory.
     * @param {Number} [options.graceWindowMs=AiConfig.orchestrator.identityPublicationAlarm.graceWindowMs] Grace window in ms.
     * @param {Function|null} [options.hasObservationWriteAuthority=this.hasObservationWriteAuthority] Authority oracle.
     * @param {Function|null} [options.publishDefectNote=this.publishDefectNote] Defect-note mailbox publisher.
     * @param {Number} [options.now=this.now()] Observation epoch milliseconds.
     * @returns {Promise<Object>} Reconciliation disposition (`noop`, `pending`, `cleared`, `opened`, `recovered`, or `fenced`).
     */
    async reconcile({
        observation = null,
        stateDir = this.stateDir,
        graceWindowMs = AiConfig.orchestrator.identityPublicationAlarm.graceWindowMs,
        hasObservationWriteAuthority = this.hasObservationWriteAuthority,
        publishDefectNote = this.publishDefectNote,
        now = this.now()
    } = {}) {
        if (
            !(Number.isFinite(graceWindowMs) && graceWindowMs > 0) ||
            !observation ||
            typeof observation !== 'object' ||
            typeof observation.ready !== 'boolean' ||
            !this.isAuthorityHeld(hasObservationWriteAuthority)
        ) {
            return {action: 'noop'};
        }

        if (typeof publishDefectNote !== 'function') {
            throw new TypeError('IdentityPublicationDefectService: publishDefectNote callback is required');
        }

        const episode = this.readEpisodeState({stateDir});

        if (observation.ready === true) {
            if (episode.active === true) {
                const planeId      = resolveObservedPlaneId(observation, episode),
                      recoveryNote = this.composeRecoveryNote({
                          noteCore         : episode.noteCore,
                          planeId,
                          previousStateCode: episode.stateCode || 'publication-unavailable',
                          recoveredAt      : now
                      });

                if (!this.isAuthorityHeld(hasObservationWriteAuthority)) {
                    return {action: 'noop'};
                }

                await publishDefectNote(recoveryNote);
                const persisted = this.writeEpisodeState({
                    active      : false,
                    pendingSince: null,
                    recoveredAt : new Date(now).toISOString(),
                    lastNoteCore: episode.noteCore
                }, {stateDir, hasObservationWriteAuthority});

                return {action: persisted ? 'recovered' : 'fenced', subject: recoveryNote.subject};
            }

            if (Number.isFinite(episode.pendingSince)) {
                const persisted = this.writeEpisodeState({
                    active       : false,
                    pendingSince : null,
                    lastClearedAt: new Date(now).toISOString()
                }, {stateDir, hasObservationWriteAuthority});

                return {action: persisted ? 'cleared' : 'fenced'};
            }

            return {action: 'noop'};
        }

        if (episode.active === true) {
            return {action: 'noop'};
        }

        const planeId   = resolveObservedPlaneId(observation, episode),
              stateCode = typeof observation.code === 'string' && observation.code.trim()
                  ? observation.code.trim()
                  : 'publication-unavailable',
              pendingSince = Number.isFinite(episode.pendingSince) && episode.pendingSince <= now
                  ? episode.pendingSince
                  : now,
              elapsedMs    = now - pendingSince;

        if (elapsedMs < graceWindowMs) {
            const persisted = this.writeEpisodeState({
                active  : false,
                pendingSince,
                lastCode: stateCode,
                planeId
            }, {stateDir, hasObservationWriteAuthority});

            return {
                action     : persisted ? 'pending' : 'fenced',
                pendingSince,
                elapsedMs,
                remainingMs: graceWindowMs - elapsedMs
            };
        }

        const {noteCore, note} = this.composeDefectNote({
            stateCode,
            planeId,
            nonReadySince: pendingSince,
            elapsedMs,
            graceWindowMs
        });

        if (!this.isAuthorityHeld(hasObservationWriteAuthority)) {
            return {action: 'noop'};
        }

        await publishDefectNote(note);
        const persisted = this.writeEpisodeState({
            active       : true,
            pendingSince : null,
            noteCore,
            planeId,
            stateCode,
            openedAt     : new Date(now).toISOString(),
            nonReadySince: new Date(pendingSince).toISOString()
        }, {stateDir, hasObservationWriteAuthority});

        return {action: persisted ? 'opened' : 'fenced', subject: note.subject, stateCode, planeId};
    }
}

/**
 * @summary Reconciles snapshot-backed defect episodes (`engineDisk` and `identity-publication`) with isolated WARN fences.
 * Collaborator getters on `orchestrator` are read lazily only when the matching snapshot signal is present,
 * so detached-prototype test fixtures do not trigger reactive Neo `#configs` lookups on empty snapshots.
 * @param {Object} options
 * @param {Object|null} [options.orchestrator=null] Optional owning Orchestrator instance for lazy collaborator lookup.
 * @param {Object|null} options.snapshot Written deployment-state snapshot.
 * @param {Object[]|null} [options.outcomes=[]] Controller outcomes for the snapshot (`null` skips `engineDisk` reconciliation).
 * @param {String|null} [options.stateDir] Owning orchestrator runtime data directory.
 * @param {Object|null} [options.diskPressureDefectService] Disk-pressure reconciler.
 * @param {Object|null} [options.identityPublicationDefectService] Identity-publication reconciler.
 * @param {Function} [options.hasObservationWriteAuthority] Live authority oracle.
 * @param {Function} [options.publishDefectNote] Mailbox publisher.
 * @param {Function} [options.writeLog] Orchestrator logger.
 * @returns {Promise<void>}
 */
export async function reconcileSnapshotDefects({
    orchestrator = null,
    snapshot,
    outcomes = [],
    stateDir,
    diskPressureDefectService,
    identityPublicationDefectService,
    hasObservationWriteAuthority,
    publishDefectNote,
    writeLog
}) {
    const checkAuthority = hasObservationWriteAuthority
              ?? (orchestrator ? () => orchestrator.hasObservationWriteAuthority() : null),
          publish        = publishDefectNote
              ?? (orchestrator ? note => orchestrator.publishDefectNote(note) : null),
          log            = writeLog
              ?? (orchestrator ? (level, message) => orchestrator.writeLog(level, message) : null);

    if (snapshot?.engineDisk && Array.isArray(outcomes)) {
        const diskService = diskPressureDefectService ?? orchestrator?.diskPressureDefectService ?? null;

        if (diskService && checkAuthority?.()) {
            try {
                await diskService.reconcile({
                    engineDisk                  : snapshot.engineDisk,
                    outcomes,
                    stateDir                    : stateDir ?? orchestrator?.dataDir ?? null,
                    hasObservationWriteAuthority: checkAuthority,
                    publishDefectNote           : publish
                });
            } catch (error) {
                log?.('WARN', `[Orchestrator] Disk-pressure defect episode reconciliation failed: ${error.message}`);
            }
        }
    }

    const mcService = Array.isArray(snapshot?.services)
        ? snapshot.services.find(service => service?.serviceKey === 'mc-server')
        : null;

    if (mcService?.identityPublication) {
        const idPubService = identityPublicationDefectService ?? orchestrator?.identityPublicationDefectService ?? null;

        if (idPubService && checkAuthority?.()) {
            try {
                await idPubService.reconcile({
                    observation                 : mcService.identityPublication,
                    stateDir                    : stateDir ?? orchestrator?.dataDir ?? null,
                    hasObservationWriteAuthority: checkAuthority,
                    publishDefectNote           : publish
                });
            } catch (error) {
                log?.('WARN', `[Orchestrator] Identity-publication defect episode reconciliation failed: ${error.message}`);
            }
        }
    }
}

export default Neo.setupClass(IdentityPublicationDefectService);
