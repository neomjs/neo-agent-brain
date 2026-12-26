import {redactCredentials} from './redactCredentials.mjs';
import {redactReadFailure} from './redactReadFailure.mjs';

/**
 * @module ai/services/fleet/fleetReadModelPrimitives
 * @summary Shared pure primitives for the Fleet cockpit's read-model sources, bridge wirings, and
 * activity/state adapters. Centralizes bridge-slot wiring, timestamp coercion, paging validation,
 * canonical viewer resolution, fail-honest read-failure logging/formatting, per-agent and map axis
 * evaluation, credential-safe reason normalization, capability envelopes, and mailbox/activity
 * field normalizers without configuration, environment reads, or mutable module state.
 */

/**
 * @summary Canonical `@identity` pattern admitted at Fleet read-model ingress trust boundaries.
 * @type {RegExp}
 */
export const CANONICAL_IDENTITY = /^@[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * @summary Default page size for paged Fleet read-model sources.
 * @type {Number}
 */
export const DEFAULT_SOURCE_PAGE_LIMIT = 20;

/**
 * @summary Hard ceiling for paged Fleet read-model sources.
 * @type {Number}
 */
export const MAX_SOURCE_PAGE_LIMIT = 50;

/**
 * @summary Validate required bridge collaborators, compose source options, and install the created
 * source on `bridge[slot]`.
 *
 * `passthrough` is intentionally distinct from `optionalFunctions`: a non-function truthy `now`
 * must reach `createSource` so the source's own `TypeError` guard fires rather than being dropped
 * silently at the wiring boundary.
 * @param {Object} [options={}] Caller-supplied wiring arguments (including optional `bridge` and
 *     `createSource` overrides).
 * @param {Object} spec Declarative slot wiring contract (`bridge`, `createSource`, `slot`,
 *     `required`, `nullable`, `optionalFunctions`, `passthrough`).
 * @returns {Object|null} The installed source, or `null` when a required collaborator is missing.
 */
export function wireFleetBridgeSource(options = {}, spec) {
    const sourceOptions = {};

    for (const key of spec.required ?? []) {
        if (typeof options[key] !== 'function') return null;
        sourceOptions[key] = options[key]
    }
    for (const key of spec.nullable ?? []) {
        sourceOptions[key] = options[key] === undefined ? null : options[key]
    }
    for (const key of spec.optionalFunctions ?? []) {
        if (typeof options[key] === 'function') sourceOptions[key] = options[key]
    }
    for (const key of spec.passthrough ?? []) {
        if (options[key]) sourceOptions[key] = options[key]
    }

    const targetBridge = options.bridge === undefined ? spec.bridge : options.bridge,
          factory      = options.createSource === undefined ? spec.createSource : options.createSource;

    return (targetBridge[spec.slot] = factory(sourceOptions))
}

/**
 * @summary Assert that every value in `values` is a function, throwing `TypeError(message)` otherwise.
 * @param {Array<*>} values Collaborator values to validate.
 * @param {String} message Exact error message to throw on mismatch.
 * @returns {void}
 */
export function assertFunctions(values, message) {
    if (values.some(value => typeof value !== 'function')) {
        throw new TypeError(message)
    }
}

/**
 * @summary Coerce a value to an array, returning `[]` for non-arrays.
 * @param {*} value Candidate value.
 * @returns {Array<*>}
 */
export function asArray(value) {
    return Array.isArray(value) ? value : []
}

/**
 * @summary Return a non-empty string verbatim, or `null` for empty/non-string values.
 * @param {*} value Candidate value.
 * @returns {String|null}
 */
export function toNonEmptyString(value) {
    return typeof value === 'string' && value ? value : null
}

/**
 * @summary Coerce one supported time value (`Date`, finite epoch ms, or parseable string) to finite
 * epoch milliseconds, or `null` when absent or unparseable.
 * @param {Date|String|Number|null|undefined} value Candidate timestamp.
 * @returns {Number|null}
 */
export function toMsOrNull(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;

    const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);

    return Number.isFinite(ms) ? ms : null
}

/**
 * @summary Alias of {@link toMsOrNull} for adapter timestamp comparisons.
 * @param {Date|String|Number|null|undefined} value Candidate timestamp.
 * @returns {Number|null}
 */
export const toTime = toMsOrNull;

/**
 * @summary Coerce one supported time value to finite epoch milliseconds, throwing a `TypeError`
 * prefixed with `label` when unparseable or non-finite.
 * @param {Date|String|Number} value Candidate timestamp.
 * @param {String} name Parameter name reported in the error message.
 * @param {String} label Source error prefix (e.g. `'fleet memories'`).
 * @returns {Number}
 */
export function toMs(value, name, label) {
    const ms = toMsOrNull(value);

    if (ms === null) throw new TypeError(`${label}: ${name} must be a finite timestamp`);

    return ms
}

/**
 * @summary Convert a supported time value to an ISO-8601 instant, or `null` when not a valid time.
 * @param {*} value Candidate timestamp.
 * @returns {String|null}
 */
export function toIsoOrNull(value) {
    const ms = toMsOrNull(value);

    return ms === null ? null : new Date(ms).toISOString()
}

/**
 * @summary Convert a supported time value to an ISO-8601 instant, falling back deterministically to
 * `fallback` (default `new Date()`) when `value` is nullish or invalid.
 *
 * `null` is treated as MISSING, never as epoch 0: `new Date(null)` would silently rank an
 * anchorless event into 1970 instead of taking the declared fallback.
 * @param {*} value Candidate timestamp.
 * @param {Date|String|Number} [fallback=new Date()] Deterministic fallback timestamp.
 * @returns {String}
 */
export function toIsoString(value, fallback = new Date()) {
    const date = value == null ? new Date(NaN) : (value instanceof Date ? value : new Date(value));

    if (!Number.isNaN(date.getTime())) return date.toISOString();

    return (fallback instanceof Date ? fallback : new Date(fallback)).toISOString()
}

/**
 * @summary Validate a source paging offset: absent resolves to `0`; anything other than a
 * non-negative integer throws `TypeError`.
 * @param {Number|undefined} offset Requested offset.
 * @param {String} label Source error prefix.
 * @returns {Number}
 */
export function validateOffset(offset, label) {
    if (offset === undefined) return 0;
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError(`${label}: offset must be a non-negative integer`);

    return offset
}

/**
 * @summary Validate a source page size: absent resolves to `defaultLimit`; anything outside the
 * closed integer range `[1, maxLimit]` throws `TypeError` rather than clamping.
 * @param {Number|undefined} limit Requested page size.
 * @param {String} label Source error prefix.
 * @param {Object} [bounds] Optional `{defaultLimit, maxLimit}` bounds.
 * @returns {Number}
 */
export function validateLimit(limit, label, {defaultLimit = DEFAULT_SOURCE_PAGE_LIMIT, maxLimit = MAX_SOURCE_PAGE_LIMIT} = {}) {
    if (limit === undefined) return defaultLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
        throw new TypeError(`${label}: limit must be an integer between 1 and ${maxLimit}`)
    }

    return limit
}

/**
 * @summary Build a per-call async viewer resolver enforcing {@link CANONICAL_IDENTITY}.
 * @param {Function} resolveViewerIdentity Injected transport-stamped viewer resolver.
 * @param {String} label Source error prefix.
 * @returns {Function} `() => Promise<String>` returning the validated canonical `@identity`.
 */
export function createCanonicalViewerResolver(resolveViewerIdentity, label) {
    return async () => {
        const viewer = await resolveViewerIdentity();

        if (typeof viewer !== 'string' || !CANONICAL_IDENTITY.test(viewer)) {
            throw new Error(`${label}: authenticated ingress did not bind a canonical viewer identity`)
        }

        return viewer
    }
}

/**
 * @summary Redact a read failure through {@link redactReadFailure}, log one `[fleet]` server-side
 * warning line, and build either a top-level capability unavailable envelope (when `capturedAt` is
 * given) or an axis-level unavailable slot (or `{detail}` when `reason` is omitted).
 * @param {Object} options Failure description (`error`, `logPrefix`, `fallbackDetail`, `reason`,
 *     `capturedAt`, `extra`).
 * @returns {Object}
 */
export function logAndFormatReadFailure({
    error,
    logPrefix,
    fallbackDetail = 'no legible error',
    reason,
    capturedAt,
    extra = {}
}) {
    const detail = redactReadFailure(error);

    console.warn(`[fleet] ${logPrefix}: ${detail ?? fallbackDetail}`);

    if (reason === undefined) return {detail};

    const status = {
        state: 'unavailable',
        reason,
        ...(capturedAt !== undefined ? {capturedAt} : {}),
        ...(detail ? {detail} : {})
    };

    return capturedAt !== undefined ? {capability: status, ...extra} : {...extra, ...status}
}

/**
 * @summary Execute one paged read-model operation and project its response into the standard
 * fail-honest `{capability, ...shared, [outputKey], count, total}` envelope.
 * @param {Object} options Paged read contract (`operation`, `request`, `capturedAt`, `shared`,
 *     `logPrefix`, `reasonPrefix`, `resultKey`, `outputKey`).
 * @returns {Promise<Object>}
 */
export async function readPagedSourceOperation({
    operation,
    request,
    capturedAt,
    shared,
    logPrefix,
    reasonPrefix,
    resultKey,
    outputKey
}) {
    const empty = {...shared, [outputKey]: [], count: 0, total: null};
    let   result;

    try {
        result = await operation(request)
    } catch (error) {
        return logAndFormatReadFailure({error, logPrefix, reason: `${reasonPrefix}-read-failed`, capturedAt, extra: empty})
    }

    const rows = result && typeof result === 'object' ? result[resultKey] : null;

    if (!Array.isArray(rows)) {
        return {capability: {state: 'unavailable', reason: `${reasonPrefix}-payload-unrecognized`, capturedAt}, ...empty}
    }

    return {
        capability : {state: 'wired', capturedAt},
        ...shared,
        [outputKey]: rows,
        count      : Number.isFinite(result.count) ? result.count : rows.length,
        total      : Number.isFinite(result.total) ? result.total : rows.length
    }
}

/**
 * @summary Run a `{state: 'observed'|'unknown', reason, byIdentity: Map}` axis resolver under the
 * fail-honest contract: throws and out-of-contract answers degrade to `unknown` with an empty Map.
 * @param {Function} resolver Async or sync axis resolver.
 * @param {Object} options Axis label and redaction posture (`label`, `redact`).
 * @returns {Promise<{state: 'observed'|'unknown', reason: String|null, byIdentity: Map}>}
 */
export async function resolveObservedMapAxis(resolver, {label, redact = true}) {
    let answer;

    try {
        answer = await resolver()
    } catch (error) {
        const reason = redact ? (redactReason(error) || `${label} read failed`) : normalizeError(error);

        return {state: 'unknown', reason, byIdentity: new Map()}
    }

    const state = answer?.state;

    if ((state !== 'observed' && state !== 'unknown') || !(answer?.byIdentity instanceof Map)) {
        return {state: 'unknown', reason: `${label} resolver returned an out-of-contract value`, byIdentity: new Map()}
    }

    if (state === 'unknown') {
        const reason = redact
            ? (redactReason(answer.reason) || `${label} resolver answered unknown`)
            : (answer.reason ?? `${label} resolver answered unknown`);

        return {state: 'unknown', reason, byIdentity: answer.byIdentity}
    }

    return {state: 'observed', reason: null, byIdentity: answer.byIdentity}
}

/**
 * @summary Evaluate one per-agent state reader under the row-local fail-honest contract shared by
 * wake and throttle adapters, updating `counters.failedRows` and `counters.invalidRows` in place.
 * @param {Object} agent Registry roster row.
 * @param {Function|null} reader Per-agent sync or async state reader.
 * @param {Object} options Validation contract (`allowedStates`, `noReaderReason`, `counters`).
 * @returns {Promise<{value: String, reason: String|null}>}
 */
export async function readAgentAxisValue(agent, reader, {allowedStates, noReaderReason, counters}) {
    if (!reader) return {value: 'unknown', reason: noReaderReason};

    try {
        const answer = await reader(agent);

        if (answer === 'unknown') return {value: 'unknown', reason: 'truth source answered unknown'};
        if (allowedStates.includes(answer)) return {value: answer, reason: null};

        counters.invalidRows++;
        return {value: 'unknown', reason: 'truth source returned an out-of-contract value'}
    } catch (error) {
        counters.failedRows++;
        return {value: 'unknown', reason: redactReason(error, {emptyFallback: 'source unavailable'})}
    }
}

/**
 * @summary Strip known credential families from untrusted text crossing into a Body-facing DTO.
 * @param {*} text Untrusted diagnostic or display text.
 * @returns {String}
 */
export function redactSecretText(text) {
    return redactCredentials(text)
}

/**
 * @summary Normalize a failure into a single-line, credential-redacted, bounded diagnostic string.
 * Always runs {@link redactCredentials} BEFORE capping length so a token near the truncation
 * boundary can never be severed before redaction.
 * @param {*} error Error instance or message value.
 * @param {Object} [options] Optional `{fallback, maxLength}` overrides.
 * @returns {String}
 */
export function normalizeError(error, {fallback = 'source unavailable', maxLength = 240} = {}) {
    return redactCredentials(String(error?.message || error || fallback)).replace(/\s+/g, ' ').slice(0, maxLength)
}

/**
 * @summary Redact and bound an optional diagnostic reason, returning `null` for `null`/`undefined`
 * and preserving caller-specific empty-string fallback behavior (`'source unavailable'` on wake
 * and throttle adapters vs `null` on presence and wake-routes sources). Always runs
 * {@link redactCredentials} BEFORE `.slice(0, maxLength)`.
 * @param {*} value Error instance, string, or nullish value.
 * @param {Object} [options] Optional `{emptyFallback, maxLength}` overrides.
 * @returns {String|null}
 */
export function redactReason(value, {emptyFallback = null, maxLength = 240} = {}) {
    if (value == null) return null;
    if (emptyFallback !== null) return normalizeError(value, {fallback: emptyFallback, maxLength});

    const text = String(value?.message || value || '').replace(/\s+/g, ' ').trim();

    return text ? redactCredentials(text).slice(0, maxLength) : null
}

/**
 * @summary Build the standard Fleet cockpit capability envelope `{source, state, confidence,
 * capturedAt, reason}` plus optional additive fields, optionally frozen.
 * @param {Object} options Envelope fields (`source`, `state`, `confidence`, `capturedAt`, `reason`,
 *     `extra`, `freeze`).
 * @returns {Object}
 */
export function createCapabilityEnvelope({source, state, confidence, capturedAt, reason = null, extra = null, freeze = false}) {
    const envelope = {source, state, confidence, capturedAt, reason, ...(extra || {})};

    return freeze ? Object.freeze(envelope) : envelope
}

/**
 * @summary Collapse whitespace, redact credentials before capping, and bound a message subject string.
 * @param {*} subject Raw subject value.
 * @param {Number} [maxLength=180] Maximum output length.
 * @returns {String|null}
 */
export function normalizeSubject(subject, maxLength = 180) {
    if (!subject) return null;

    return redactCredentials(String(subject).replace(/\s+/g, ' ').trim()).slice(0, maxLength)
}

/**
 * @summary Normalize hash-prefixed or numeric ticket references into sorted positive safe integers.
 * @param {*} [values=[]] Candidate ticket reference list.
 * @param {Object} [options] Optional `{freeze}` flag.
 * @returns {Number[]}
 */
export function normalizeRelatedTickets(values = [], {freeze = false} = {}) {
    const tickets = asArray(values)
        .map(value => Number(String(value).replace(/^#/, '')))
        .filter(value => Number.isSafeInteger(value) && value > 0)
        .sort((a, b) => a - b);

    return freeze ? Object.freeze(tickets) : tickets
}

/**
 * @summary Normalize a login/agent handle string (stripping leading `@`) or actor object (`login`/`name`).
 * @param {*} value Raw string or `{login, name}` object.
 * @returns {String|null}
 */
export function normalizeAgentLogin(value) {
    if (!value) return null;
    if (typeof value === 'string') return value.replace(/^@/, '');

    return value.login || value.name || null
}

/**
 * @summary Derive a mailbox message's status word (`retracted`, optionally `archived`, `read`, or `unread`).
 * @param {Object} message Mailbox message summary.
 * @param {Object} [options] Explicit `{includeArchived}` toggle (`false` on active-inbox mirror surfaces).
 * @returns {'retracted'|'archived'|'read'|'unread'}
 */
export function getMessageStatus(message, {includeArchived = false} = {}) {
    if (message.retracted) return 'retracted';
    if (includeArchived && message.archivedAt) return 'archived';
    if (message.readAt) return 'read';

    return 'unread'
}

/**
 * @summary Classify a mailbox recipient address (`unknown`, `broadcast`, `agent`, optionally
 * `role`/`human`, or `other`).
 * @param {*} to Raw recipient field.
 * @param {Object} [options] Explicit `{includeNamespaceClasses}` toggle (`false` maps `role:`/`human:` to `'other'`).
 * @returns {'unknown'|'broadcast'|'agent'|'role'|'human'|'other'}
 */
export function getRecipientClass(to, {includeNamespaceClasses = false} = {}) {
    if (!to) return 'unknown';
    if (to === 'AGENT:*') return 'broadcast';

    const value = String(to);

    if (value.startsWith('@')) return 'agent';
    if (includeNamespaceClasses && value.startsWith('role:')) return 'role';
    if (includeNamespaceClasses && value.startsWith('human:')) return 'human';

    return 'other'
}
