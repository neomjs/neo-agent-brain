/**
 * @module ai/services/fleet/acp/seatOptions
 * @summary Cohesive option-lifecycle controller for {@link Neo.ai.services.fleet.acp.Seat}:
 * session-open restore before the first prompt, mid-turn deferral, complete-replacement handling,
 * agent-side update handling without echo loops, oversight-removing mode confirmation, and durable
 * per-seat persistence.
 */

import AiConfig from '../../../config.mjs';
import {
    buildOptionStateSnapshot,
    diffConfigOptions,
    extractSessionConfigOptions,
    findConfigOption,
    flattenSelectOptions,
    isOversightRemovingOption,
    isValidOptionValue,
    normalizeConfigOptions,
    requiresOptionConfirmation,
    sortRestoreEntries,
    validateOptionSelection
} from './optionHelpers.mjs';
import {
    loadSeatOptions,
    resolveSeatOptionsPath,
    saveSeatOptions
} from './optionStore.mjs';
import {
    formatOptionConfirmationPrompt,
    normalizePermissionOptions
} from './permissionFormatting.mjs';
import {redactValue} from './transcriptParts.mjs';

/**
 * @summary Ensures and returns the seat's internal option-state bag.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @returns {Object}
 */
export function ensureOptionBag(seat) {
    return seat.optionBag ??= {
        activeRpcCount      : 0,
        desiredChoices      : {},
        flushing            : false,
        inFlightOptionRpc   : null,
        legacyMethods       : {},
        notices             : [],
        pendingChanges      : [],
        pendingConfirmations: [],
        rpcTail             : Promise.resolve(),
        syncingChoices      : false
    }
}

/**
 * @summary Reports whether `seat` has in-flight or queued mid-turn option changes.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @returns {Boolean}
 */
export function hasPendingOptionWork(seat) {
    const bag = seat.optionBag;

    return Boolean(bag && (bag.flushing || bag.pendingChanges.length > 0 || bag.activeRpcCount > 0))
}

/**
 * @summary Serializes live option RPC execution on `seat` in strict FIFO arrival order so concurrent
 * requests never interleave or allow a slower earlier response to overwrite a newer selection.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Function}                       fn
 * @returns {Promise<*>}
 * @private
 */
function runSerializedOptionRpc(seat, fn) {
    const
        bag  = ensureOptionBag(seat),
        prev = bag.rpcTail.catch(() => {});

    bag.activeRpcCount++;

    const next = prev.then(async () => {
        try {
            return await fn()
        } finally {
            bag.activeRpcCount = Math.max(0, bag.activeRpcCount - 1);

            if (bag.activeRpcCount === 0 && !bag.flushing && !seat.isDestroyed && !seat.ending && seat.state === 'idle') {
                seat.drainIdleWork?.()
            }
        }
    });

    bag.rpcTail = next.catch(() => {});

    return next
}

/**
 * @summary Refreshes the seat's reactive `optionState` snapshot from live options, choices, notices,
 * pending mid-turn changes, and pending oversight confirmations.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 */
export function refreshSeatOptionState(seat) {
    const bag = ensureOptionBag(seat);

    seat.optionState = buildOptionStateSnapshot({
        choices             : bag.desiredChoices,
        configOptions       : seat.configOptions,
        notices             : bag.notices,
        pendingChanges      : bag.pendingChanges,
        pendingConfirmations: bag.pendingConfirmations
    })
}

/**
 * @summary Synchronizes the seat's reactive `optionChoices` config without triggering outbound RPCs.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 */
export function syncSeatOptionChoices(seat) {
    const bag = ensureOptionBag(seat);

    bag.syncingChoices = true;

    try {
        seat.optionChoices = {...bag.desiredChoices}
    } finally {
        bag.syncingChoices = false
    }
}

/**
 * @summary Loads persisted per-seat choices on seat construction and merges any explicit initial
 * `optionChoices` config supplied to the constructor.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 */
export function initSeatOptions(seat) {
    const
        bag       = ensureOptionBag(seat),
        storePath = resolveSeatOptionsPath(seat.optionsDir),
        stored    = storePath ? loadSeatOptions(storePath).choices : {},
        initial   = seat.optionChoices && typeof seat.optionChoices === 'object' && !Array.isArray(seat.optionChoices)
            ? seat.optionChoices
            : {};

    bag.desiredChoices = {};

    for (const [key, value] of Object.entries({...stored, ...initial})) {
        if (typeof key === 'string' && key.length > 0 && isValidOptionValue(value)) {
            bag.desiredChoices[key] = value
        }
    }

    if (storePath && Object.keys(initial).length > 0) {
        saveSeatOptions(storePath, bag.desiredChoices)
    }

    syncSeatOptionChoices(seat);
    refreshSeatOptionState(seat)
}

/**
 * @summary Persists the seat's current desired choices to its per-seat `options.json` store.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 */
export function persistSeatOptions(seat) {
    const
        bag       = ensureOptionBag(seat),
        storePath = resolveSeatOptionsPath(seat.optionsDir);

    storePath && saveSeatOptions(storePath, bag.desiredChoices)
}

/**
 * @summary Emits one `optionChange` event on `seat` with scrubbed values.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         payload
 * @private
 */
function emitOptionChange(seat, payload) {
    if (seat.isDestroyed) return;

    seat.fire('optionChange', {
        actor        : payload.actor ?? 'agent',
        category     : payload.category ?? null,
        changeKind   : payload.changeKind ?? 'changed',
        name         : payload.name ?? payload.optionId ?? null,
        optionId     : payload.optionId,
        previousValue: payload.previousValue ?? null,
        reason       : payload.reason ?? null,
        seat,
        sessionId    : payload.sessionId ?? seat.sessionId ?? null,
        value        : payload.value ?? null
    })
}

/**
 * @summary Removes stale `pendingConfirmations` entries whose option vanished from `configOptions`,
 * whose desired value is no longer valid, or whose desired value is already active.
 * @param {Object}   bag
 * @param {Object[]} [configOptions=[]]
 * @private
 */
function prunePendingConfirmations(bag, configOptions=[]) {
    if (!bag?.pendingConfirmations.length) return;

    bag.pendingConfirmations = bag.pendingConfirmations.filter(item => {
        const validation = validateOptionSelection(configOptions, item.optionId, item.desiredValue);

        return validation.valid && validation.option.currentValue !== item.desiredValue
    })
}

/**
 * @summary Builds the confirmation payload (`asked` and normalized `option`) returned when a
 * `setSeatOption` call requires explicit person confirmation, matching `PermissionService`'s
 * `asked` and `option` shapes so one client renderer draws both prompts.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         details
 * @param {Object|null}                    [details.choice=null]
 * @param {Object}                         details.option
 * @param {String|Boolean}                 details.value
 * @returns {{asked: Object, option: Object}}
 * @private
 */
function buildOptionConfirmation(seat, {choice=null, option, value}) {
    const
        bag          = ensureOptionBag(seat),
        flatChoices  = flattenSelectOptions(option),
        currentValue = option?.currentValue !== undefined && option?.currentValue !== null && option?.currentValue !== ''
            ? option.currentValue
            : (bag.desiredChoices[option?.id] ?? null),
        currentChoice = typeof currentValue === 'boolean'
            ? {name: currentValue ? 'On' : 'Off', value: currentValue}
            : (flatChoices.find(item => item.value === currentValue) ?? null),
        targetChoice  = choice
            ?? (typeof value === 'boolean'
                ? {name: value ? 'On' : 'Off', value}
                : (flatChoices.find(item => item.value === value) ?? null)),
        asked         = formatOptionConfirmationPrompt({
            choice: targetChoice,
            currentChoice,
            currentValue,
            option,
            seatId: seat.agentId ?? null,
            value
        }),
        optionId      = typeof option?.id === 'string' && option.id.trim().length > 0 ? option.id.trim() : 'option',
        optionLabel   = redactValue(typeof targetChoice?.name === 'string' && targetChoice.name.trim().length > 0
            ? targetChoice.name.trim()
            : String(value)),
        formattedOpt  = normalizePermissionOptions([{
            kind: 'config_option',
            name: optionLabel,
            optionId
        }])[0];

    return {asked, option: formattedOpt}
}

/**
 * @summary Builds the canonical `status: 'confirmation-required'` reply carrying the 6-key `asked`
 * prompt and normalized `option` for both offline and live-session `setSeatOption` confirmation
 * gates so both call sites stay identical.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         details
 * @param {Object|null}                    [details.choice=null]
 * @param {Object}                         details.option
 * @param {String}                         details.optionId
 * @param {String|Boolean}                 details.value
 * @returns {Object}
 * @private
 */
function buildConfirmationRequiredReply(seat, {choice=null, option, optionId, value}) {
    const {asked, option: formattedOption} = buildOptionConfirmation(seat, {choice, option, value});

    return {
        asked,
        configOptions       : seat.configOptions,
        ok                  : false,
        option              : formattedOption,
        optionId,
        optionState         : seat.optionState,
        reason              : 'oversight-confirmation-required',
        requiresConfirmation: true,
        seatId              : seat.agentId ?? null,
        status              : 'confirmation-required',
        value
    }
}

/**
 * @summary Sends one `session/set_config_option` (or legacy `session/set_mode`/`session/set_model`)
 * RPC, replaces `seat.configOptions` completely with the agent's answer, records the direct change
 * under `actor` and any dependent changes under `'agent'`, and updates `optionState`.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         params
 * @param {String}                         params.actor
 * @param {Object}                         params.option
 * @param {String}                         params.optionId
 * @param {Boolean}                        [params.persist=true]
 * @param {String}                         [params.reason='user-selected']
 * @param {String|Boolean}                 params.value
 * @returns {Promise<Object>}
 * @private
 */
async function sendOptionChangeRpc(seat, {actor, option, optionId, persist=true, reason='user-selected', value}) {
    const
        bag             = ensureOptionBag(seat),
        previousOptions = seat.configOptions ?? [],
        previousValue   = option?.currentValue ?? null,
        legacyMethod    = bag.legacyMethods?.[optionId] ?? null,
        wireCall        = seat.connection.encodeSetConfigOption({
            configId : optionId,
            legacyMethod,
            sessionId: seat.sessionId,
            type     : option?.type ?? null,
            value
        }),
        inFlight        = {bufferedOptions: null};

    bag.inFlightOptionRpc = inFlight;

    let answer;

    try {
        answer = await seat.connection.request({
            ...wireCall,
            signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)
        })
    } finally {
        if (bag.inFlightOptionRpc === inFlight) {
            bag.inFlightOptionRpc = null
        }
    }

    const hasReturnedCatalog = Array.isArray(answer?.configOptions) || Array.isArray(inFlight.bufferedOptions);
    let   nextOptions;

    if (Array.isArray(answer?.configOptions)) {
        nextOptions = normalizeConfigOptions(answer.configOptions)
    } else if (Array.isArray(inFlight.bufferedOptions)) {
        nextOptions = inFlight.bufferedOptions
    } else {
        // Legacy `session/set_mode` / `session/set_model` return `{}`; reflect the accepted value locally.
        nextOptions = previousOptions.map(item =>
            item.id === optionId ? {...item, currentValue: value} : item
        )
    }

    const
        changes        = diffConfigOptions(previousOptions, nextOptions),
        returnedOption = findConfigOption(nextOptions, optionId),
        effectiveValue = returnedOption ? returnedOption.currentValue : null,
        applied        = hasReturnedCatalog ? Boolean(returnedOption && effectiveValue === value) : true;

    seat.configOptions       = nextOptions;
    bag.notices              = bag.notices.filter(item => item.optionId !== optionId);
    bag.pendingConfirmations = bag.pendingConfirmations.filter(item => item.optionId !== optionId);
    prunePendingConfirmations(bag, nextOptions);

    if (!applied) {
        const
            unchangedReason = returnedOption ? 'agent-retained-current-value' : 'option-not-returned',
            message         = returnedOption
                ? `Agent kept '${returnedOption.name}' at '${effectiveValue}' instead of applying '${value}'.`
                : `Agent removed option '${optionId}' instead of applying '${value}'.`;

        bag.notices.push({
            code        : 'option-unchanged',
            currentValue: effectiveValue,
            desiredValue: value,
            message,
            optionId
        });

        // Keep persisted/reactive desired state truthful to the catalog; never save the rejected value.
        if (persist && returnedOption && effectiveValue !== previousValue && isValidOptionValue(effectiveValue)) {
            bag.desiredChoices[optionId] = effectiveValue;
            persistSeatOptions(seat)
        }

        syncSeatOptionChoices(seat);
        refreshSeatOptionState(seat);

        for (const change of changes) {
            emitOptionChange(seat, {
                actor        : 'agent',
                category     : change.category,
                changeKind   : change.changeKind,
                name         : change.name,
                optionId     : change.optionId,
                previousValue: change.previousValue,
                reason       : change.optionId === optionId ? unchangedReason : `dependent-on:${optionId}`,
                sessionId    : seat.sessionId,
                value        : change.value
            })
        }

        return {
            changes,
            configOptions : seat.configOptions,
            ok            : false,
            optionId,
            optionState   : seat.optionState,
            reason        : unchangedReason,
            requestedValue: value,
            status        : 'unchanged',
            value         : effectiveValue
        }
    }

    if (persist) {
        bag.desiredChoices[optionId] = effectiveValue;
        persistSeatOptions(seat);
        syncSeatOptionChoices(seat)
    }

    refreshSeatOptionState(seat);

    const directChange = changes.find(item => item.optionId === optionId) ?? null;

    if (directChange) {
        emitOptionChange(seat, {
            actor,
            category     : directChange.category,
            changeKind   : directChange.changeKind,
            name         : directChange.name,
            optionId     : directChange.optionId,
            previousValue: directChange.previousValue,
            reason,
            sessionId    : seat.sessionId,
            value        : directChange.value
        })
    } else if (!hasReturnedCatalog && previousValue !== effectiveValue) {
        emitOptionChange(seat, {
            actor,
            category  : option?.category ?? null,
            changeKind: 'changed',
            name      : option?.name ?? optionId,
            optionId,
            previousValue,
            reason,
            sessionId : seat.sessionId,
            value     : effectiveValue
        })
    }

    for (const dependent of changes) {
        if (dependent.optionId === optionId) continue;

        emitOptionChange(seat, {
            actor        : 'agent',
            category     : dependent.category,
            changeKind   : dependent.changeKind,
            name         : dependent.name,
            optionId     : dependent.optionId,
            previousValue: dependent.previousValue,
            reason       : `dependent-on:${optionId}`,
            sessionId    : seat.sessionId,
            value        : dependent.value
        })
    }

    return {
        changes,
        configOptions: seat.configOptions,
        ok           : true,
        optionId,
        optionState  : seat.optionState,
        status       : 'applied',
        value        : effectiveValue
    }
}

/**
 * @summary Captures initial `configOptions` from an opened session response and restores all saved
 * per-seat choices **before** the seat transitions to `idle` and accepts its first prompt.
 *
 * - Applies `model` before dependent options (such as `effort` / `thinking`) so options unlocked by
 *   the restored model are present before their own restore step runs.
 * - Leaves the agent's default and records a clear notice + `optionChange` entry if a saved choice
 *   vanished or is no longer offered.
 * - Never applies an oversight-removing mode from stored choices, and never asks for it here either: a
 *   start would wait for a person. The choice stands in `pendingConfirmations` until somebody sets it
 *   again, and the agent's safe default stays active.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         answer Session open/resume/load RPC response.
 * @returns {Promise<void>}
 */
export async function applySessionOpenOptions(seat, answer) {
    const
        bag                            = ensureOptionBag(seat),
        storePath                      = resolveSeatOptionsPath(seat.optionsDir),
        {configOptions, legacyMethods} = extractSessionConfigOptions(answer);

    if (storePath && Object.keys(bag.desiredChoices).length === 0) {
        const stored = loadSeatOptions(storePath).choices;

        if (Object.keys(stored).length > 0) {
            bag.desiredChoices = {...stored};
            syncSeatOptionChoices(seat)
        }
    }

    bag.legacyMethods        = legacyMethods;
    bag.notices              = [];
    bag.pendingConfirmations = [];
    seat.configOptions       = configOptions;
    refreshSeatOptionState(seat);

    const desiredEntries = sortRestoreEntries(Object.entries(bag.desiredChoices), seat.configOptions);

    for (const [optionId, desiredValue] of desiredEntries) {
        if (seat.isDestroyed || seat.ending || !seat.connection || seat.connection.closeReason) break;

        const validation = validateOptionSelection(seat.configOptions, optionId, desiredValue);

        if (!validation.valid) {
            const
                currentValue = validation.option?.currentValue ?? null,
                message      = validation.option
                    ? `Saved choice '${desiredValue}' for '${validation.option.name}' is no longer offered; using agent default '${currentValue}'.`
                    : `Saved option '${optionId}' (choice '${desiredValue}') is not offered by this agent; leaving agent defaults.`;

            bag.notices.push({
                code        : 'choice-vanished',
                currentValue,
                desiredValue,
                message,
                optionId
            });
            refreshSeatOptionState(seat);
            emitOptionChange(seat, {
                actor        : 'seat',
                category     : validation.option?.category ?? null,
                changeKind   : 'notice',
                name         : validation.option?.name ?? optionId,
                optionId,
                previousValue: desiredValue,
                reason       : validation.reason === 'option-not-offered' ? 'option-vanished' : 'choice-vanished',
                sessionId    : seat.sessionId,
                value        : currentValue
            });
            continue
        }

        const {option} = validation;

        if (option.currentValue === desiredValue) continue;

        if (isOversightRemovingOption(option, desiredValue)) {
            const
                code    = 'oversight-confirmation-required',
                message = `Saved choice '${desiredValue}' for '${option.name}' removes human oversight and requires confirmation before enabling; keeping safe default '${option.currentValue}'.`;

            bag.pendingConfirmations.push({
                category    : option.category ?? null,
                currentValue: option.currentValue,
                desiredValue,
                message,
                name        : option.name,
                optionId,
                reason      : 'oversight-removing-mode'
            });
            bag.notices.push({
                code,
                currentValue: option.currentValue,
                desiredValue,
                message,
                optionId
            });
            refreshSeatOptionState(seat);
            emitOptionChange(seat, {
                actor        : 'seat',
                category     : option.category ?? null,
                changeKind   : 'notice',
                name         : option.name,
                optionId,
                previousValue: desiredValue,
                reason       : code,
                sessionId    : seat.sessionId,
                value        : option.currentValue
            });
            continue
        }

        await runSerializedOptionRpc(seat, () => sendOptionChangeRpc(seat, {
            actor  : 'seat',
            option,
            optionId,
            persist: false,
            reason : 'restored',
            value  : desiredValue
        }))
    }

    refreshSeatOptionState(seat)
}

/**
 * @summary Handles an agent-initiated `config_option_update` or `current_mode_update` notification.
 * Replaces `seat.configOptions` completely (never keeping stale vanished dependent options), records
 * every effective change with `actor: 'agent'`, and **never** echoes a `session/set_config_option`
 * request back to the agent.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         data
 * @param {Object[]|null}                  [data.configOptions=null]
 * @param {String|null}                    [data.currentModeId=null]
 * @param {Boolean}                        [data.replay=false]
 * @param {String|null}                    [data.sessionId=null]
 */
export function handleAgentOptionUpdate(seat, {configOptions=null, currentModeId=null, replay=false, sessionId=null}) {
    const
        bag             = ensureOptionBag(seat),
        previousOptions = seat.configOptions ?? [];
    let   nextOptions;

    if (Array.isArray(configOptions)) {
        nextOptions = normalizeConfigOptions(configOptions)
    } else if (typeof currentModeId === 'string' && currentModeId.length > 0) {
        const modeOption = previousOptions.find(opt => opt.category === 'mode' || opt.id === 'mode');

        if (!modeOption) return;

        nextOptions = previousOptions.map(opt =>
            opt.id === modeOption.id ? {...opt, currentValue: currentModeId} : opt
        )
    } else {
        return
    }

    if (bag.inFlightOptionRpc) {
        bag.inFlightOptionRpc.bufferedOptions = nextOptions;
        return
    }

    const changes = diffConfigOptions(previousOptions, nextOptions);

    seat.configOptions = nextOptions;
    prunePendingConfirmations(bag, nextOptions);
    refreshSeatOptionState(seat);

    if (replay) return;

    for (const change of changes) {
        emitOptionChange(seat, {
            actor        : 'agent',
            category     : change.category,
            changeKind   : change.changeKind,
            name         : change.name,
            optionId     : change.optionId,
            previousValue: change.previousValue,
            reason       : 'agent-update',
            sessionId    : sessionId ?? seat.sessionId,
            value        : change.value
        })
    }
}

/**
 * @summary Sets one config option on `seat`:
 * - Validates against the agent's currently offered `configOptions` when a session is open.
 * - Allows only harmless changes (`model`, `thought_level` / reasoning-effort, and `mode` targets
 *   in `KNOWN_ASKING_MODES`) without confirmation; every other option change returns
 *   `status: 'confirmation-required'` with `asked` (same shape as `PermissionService`) and leaves
 *   the current state active unless `confirmed: true` is passed, both with and without an open
 *   session.
 * - Defers changes arriving during an active turn (`busy` / `asks`) into `pendingOptionChanges` so
 *   they apply cleanly right after the running turn finishes and before the next prompt.
 * - Sends `session/set_config_option`, replaces `configOptions` completely, persists the choice,
 *   and records who made the change.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object}                         params
 * @param {String}                         [params.actor='user']
 * @param {Boolean}                        [params.confirmed=false]
 * @param {String}                         params.optionId
 * @param {String|Boolean}                 params.value
 * @returns {Promise<Object>}
 */
export async function setSeatOption(seat, {actor='user', confirmed=false, optionId, value}={}) {
    const bag = ensureOptionBag(seat);

    if (typeof optionId !== 'string' || optionId.trim().length === 0) {
        return {
            configOptions: seat.configOptions,
            ok           : false,
            optionState  : seat.optionState,
            reason       : 'optionId must be a non-empty string',
            status       : 'rejected'
        }
    }

    const id = optionId.trim();

    if (!isValidOptionValue(value)) {
        return {
            configOptions: seat.configOptions,
            ok           : false,
            optionId     : id,
            optionState  : seat.optionState,
            reason       : 'value must be a non-empty string or boolean',
            status       : 'rejected'
        }
    }

    if (confirmed !== undefined && typeof confirmed !== 'boolean') {
        return {
            configOptions: seat.configOptions,
            ok           : false,
            optionId     : id,
            optionState  : seat.optionState,
            reason       : 'confirmed must be a boolean',
            status       : 'rejected'
        }
    }

    const
        isConfirmed    = confirmed === true,
        hasOpenSession = Boolean(seat.connection && !seat.connection.closeReason && seat.sessionId && !seat.ending);

    if (!hasOpenSession) {
        const
            knownOption = findConfigOption(seat.configOptions, id) ?? {category: null, id, name: id},
            storePath   = resolveSeatOptionsPath(seat.optionsDir);

        if (requiresOptionConfirmation(knownOption, value) && !isConfirmed) {
            return buildConfirmationRequiredReply(seat, {
                option  : knownOption,
                optionId: id,
                value
            })
        }

        if (!storePath) {
            return {
                configOptions: seat.configOptions,
                ok           : false,
                optionId     : id,
                optionState  : seat.optionState,
                reason       : `the seat is ${seat.state}`,
                status       : 'unavailable',
                value
            }
        }

        bag.desiredChoices[id] = value;
        persistSeatOptions(seat);
        syncSeatOptionChoices(seat);
        refreshSeatOptionState(seat);

        return {
            configOptions: seat.configOptions,
            ok           : true,
            optionId     : id,
            optionState  : seat.optionState,
            status       : 'saved-for-next-start',
            value
        }
    }

    const validation = validateOptionSelection(seat.configOptions, id, value);

    if (!validation.valid) {
        return {
            configOptions: seat.configOptions,
            ok           : false,
            optionId     : id,
            optionState  : seat.optionState,
            reason       : validation.reason,
            status       : 'rejected',
            value
        }
    }

    const
        {choice, option} = validation,
        effectiveActor   = actor;

    if (requiresOptionConfirmation(option, value) && !isConfirmed) {
        const message = `Choice '${value}' for '${option.name}' requires confirmation before enabling.`;

        prunePendingConfirmations(bag, seat.configOptions);
        bag.pendingConfirmations = [
            ...bag.pendingConfirmations.filter(item => item.optionId !== id),
            {
                category    : option.category ?? null,
                currentValue: option.currentValue,
                desiredValue: value,
                message,
                name        : option.name,
                optionId    : id,
                reason      : 'confirmation-required'
            }
        ];
        refreshSeatOptionState(seat);

        return buildConfirmationRequiredReply(seat, {
            choice,
            option,
            optionId: id,
            value
        })
    }

    const enqueuePendingOption = () => {
        const
            deferred = Promise.withResolvers(),
            existing = bag.pendingChanges.findIndex(item => item.optionId === id),
            entry    = {
                actor    : effectiveActor,
                confirmed: true,
                optionId : id,
                promise  : deferred.promise,
                reject   : deferred.reject,
                resolve  : deferred.resolve,
                value
            };

        // Own deferred settlement unconditionally so callers that do not await `applied` never trigger
        // unhandled rejections on `stop()` or flush RPC failure; direct awaiters still observe rejections.
        deferred.promise.catch(() => {});
        bag.pendingConfirmations = bag.pendingConfirmations.filter(item => item.optionId !== id);

        if (existing !== -1) {
            const superseded = bag.pendingChanges[existing];

            bag.pendingChanges[existing] = entry;
            superseded.resolve({
                configOptions: seat.configOptions,
                ok           : false,
                optionId     : id,
                optionState  : seat.optionState,
                reason       : 'superseded',
                status       : 'superseded',
                value        : superseded.value
            })
        } else {
            bag.pendingChanges.push(entry)
        }

        refreshSeatOptionState(seat);

        return {
            applied      : deferred.promise,
            configOptions: seat.configOptions,
            ok           : true,
            optionId     : id,
            optionState  : seat.optionState,
            status       : 'queued',
            value
        }
    };

    if (seat.state === 'busy' || seat.state === 'asks' || seat.reloading) {
        return enqueuePendingOption()
    }

    return runSerializedOptionRpc(seat, async () => {
        if (seat.isDestroyed || seat.ending || !seat.connection || seat.connection.closeReason || !seat.sessionId) {
            return {
                configOptions: seat.configOptions,
                ok           : false,
                optionId     : id,
                optionState  : seat.optionState,
                reason       : `the seat is ${seat.state}`,
                status       : 'unavailable',
                value
            }
        }

        if (seat.state === 'busy' || seat.state === 'asks' || seat.reloading) {
            return enqueuePendingOption()
        }

        const currentValidation = validateOptionSelection(seat.configOptions, id, value);

        if (!currentValidation.valid) {
            return {
                configOptions: seat.configOptions,
                ok           : false,
                optionId     : id,
                optionState  : seat.optionState,
                reason       : currentValidation.reason,
                status       : 'rejected',
                value
            }
        }

        return sendOptionChangeRpc(seat, {
            actor   : effectiveActor,
            option  : currentValidation.option,
            optionId: id,
            persist : true,
            reason  : 'user-selected',
            value
        })
    })
}

/**
 * @summary Applies all option changes deferred during a running turn, strictly before the next
 * queued prompt or wake turn starts.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @returns {Promise<void>}
 */
export async function flushPendingSeatOptionChanges(seat) {
    const bag = ensureOptionBag(seat);

    if (bag.flushing || !bag.pendingChanges.length) return;

    bag.flushing = true;

    try {
        while (bag.pendingChanges.length && !seat.isDestroyed && !seat.ending && seat.connection && !seat.connection.closeReason) {
            const entry = bag.pendingChanges.shift();

            refreshSeatOptionState(seat);

            try {
                const validation = validateOptionSelection(seat.configOptions, entry.optionId, entry.value);

                if (!validation.valid) {
                    const
                        currentValue = validation.option?.currentValue ?? null,
                        message      = `Deferred option '${entry.optionId}' (value '${entry.value}') could not be applied: ${validation.reason}.`;

                    bag.notices = [
                        ...bag.notices.filter(item => item.optionId !== entry.optionId),
                        {
                            code        : 'deferred-option-rejected',
                            currentValue,
                            desiredValue: entry.value,
                            message,
                            optionId    : entry.optionId,
                            reason      : validation.reason
                        }
                    ];
                    syncSeatOptionChoices(seat);
                    refreshSeatOptionState(seat);
                    emitOptionChange(seat, {
                        actor        : 'seat',
                        category     : validation.option?.category ?? null,
                        changeKind   : 'failed',
                        name         : validation.option?.name ?? entry.optionId,
                        optionId     : entry.optionId,
                        previousValue: currentValue,
                        reason       : validation.reason,
                        sessionId    : seat.sessionId,
                        value        : entry.value
                    });
                    entry.resolve({
                        configOptions: seat.configOptions,
                        ok           : false,
                        optionId     : entry.optionId,
                        optionState  : seat.optionState,
                        reason       : validation.reason,
                        status       : 'rejected',
                        value        : entry.value
                    });
                    continue
                }

                const result = await runSerializedOptionRpc(seat, () => sendOptionChangeRpc(seat, {
                    actor   : entry.actor,
                    option  : validation.option,
                    optionId: entry.optionId,
                    persist : true,
                    reason  : 'deferred-applied',
                    value   : entry.value
                }));

                entry.resolve(result)
            } catch (error) {
                const
                    scrubbed     = seat.redactError(error),
                    currentOpt   = findConfigOption(seat.configOptions, entry.optionId),
                    currentValue = currentOpt?.currentValue ?? null,
                    reason       = scrubbed instanceof Error ? scrubbed.message : String(scrubbed);

                if (!seat.isDestroyed) {
                    bag.notices = [
                        ...bag.notices.filter(item => item.optionId !== entry.optionId),
                        {
                            code        : 'deferred-option-failed',
                            currentValue,
                            desiredValue: entry.value,
                            message     : `Deferred option '${currentOpt?.name ?? entry.optionId}' failed: ${reason}`,
                            optionId    : entry.optionId,
                            reason
                        }
                    ];
                    syncSeatOptionChoices(seat);
                    refreshSeatOptionState(seat);
                    emitOptionChange(seat, {
                        actor        : 'seat',
                        category     : currentOpt?.category ?? null,
                        changeKind   : 'failed',
                        name         : currentOpt?.name ?? entry.optionId,
                        optionId     : entry.optionId,
                        previousValue: currentValue,
                        reason,
                        sessionId    : seat.sessionId,
                        value        : entry.value
                    })
                }

                entry.reject(scrubbed)
            }
        }
    } finally {
        bag.flushing = false;
        refreshSeatOptionState(seat);
        seat.drainIdleWork?.()
    }
}

/**
 * @summary Rejects any queued mid-turn option changes when the seat's process exits or is destroyed,
 * recording observable cancellation notices and rolling back optimistic reactive `optionChoices`.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Error|Symbol}                   error
 */
export function rejectPendingSeatOptionChanges(seat, error) {
    const bag = seat.optionBag;

    if (!bag) return;

    const
        hadConfirmations = bag.pendingConfirmations.length > 0,
        pending          = bag.pendingChanges;

    if (!pending.length && !hadConfirmations) return;

    const reason = error instanceof Error ? error.message : 'seat-stopped';

    bag.pendingChanges       = [];
    bag.pendingConfirmations = [];

    if (!seat.isDestroyed) {
        for (const entry of pending) {
            const
                currentOpt   = findConfigOption(seat.configOptions, entry.optionId),
                currentValue = currentOpt?.currentValue ?? null;

            bag.notices = [
                ...bag.notices.filter(item => item.optionId !== entry.optionId),
                {
                    code        : 'deferred-option-cancelled',
                    currentValue,
                    desiredValue: entry.value,
                    message     : `Deferred option '${currentOpt?.name ?? entry.optionId}' was cancelled: ${reason}`,
                    optionId    : entry.optionId,
                    reason
                }
            ];
            emitOptionChange(seat, {
                actor        : 'seat',
                category     : currentOpt?.category ?? null,
                changeKind   : 'cancelled',
                name         : currentOpt?.name ?? entry.optionId,
                optionId     : entry.optionId,
                previousValue: currentValue,
                reason,
                sessionId    : seat.sessionId,
                value        : entry.value
            })
        }

        if (pending.length) {
            syncSeatOptionChoices(seat)
        }

        refreshSeatOptionState(seat)
    }

    pending.forEach(({reject}) => reject(error))
}

/**
 * @summary Reactive handler for `seat.set({optionChoices: {...}})`: computes changed entries against
 * `oldValue`, forwards each to {@link setSeatOption}, and observes deferred settlement so rejected,
 * unchanged, failed, or cancelled queued choices roll `optionChoices` back without unhandled errors.
 * @param {Neo.ai.services.fleet.acp.Seat} seat
 * @param {Object|null}                    value
 * @param {Object|null|undefined}          oldValue
 */
export function handleOptionChoicesConfigSet(seat, value, oldValue) {
    const bag = ensureOptionBag(seat);

    if (bag.syncingChoices || oldValue === undefined || !value || typeof value !== 'object' || Array.isArray(value)) {
        return
    }

    const
        prev     = oldValue && typeof oldValue === 'object' ? oldValue : {},
        rollback = () => {
            if (!seat.isDestroyed) {
                syncSeatOptionChoices(seat)
            }
        };

    for (const [optionId, nextValue] of Object.entries(value)) {
        if (!isValidOptionValue(nextValue)) continue;
        if (prev[optionId] === nextValue && bag.desiredChoices[optionId] === nextValue) continue;

        setSeatOption(seat, {actor: 'user', optionId, value: nextValue}).then(
            result => {
                if (!result?.ok) {
                    rollback();
                    return
                }

                if (result.applied && typeof result.applied.then === 'function') {
                    result.applied.then(
                        finalResult => {
                            if (!finalResult?.ok) {
                                rollback()
                            }
                        },
                        rollback
                    )
                }
            },
            rollback
        )
    }
}
