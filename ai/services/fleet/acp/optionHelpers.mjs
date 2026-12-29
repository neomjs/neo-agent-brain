/**
 * @module ai/services/fleet/acp/optionHelpers
 * @summary Pure ACP session config-option normalization, validation, diffing, and oversight-mode
 * classification helpers. Supports both `select` (flat and grouped `SessionConfigSelectGroup`) and
 * `boolean` config options, preserves unknown categories and fields verbatim, and identifies any
 * mode or toggle that removes human oversight. Zero I/O or Neo/AiConfig imports.
 */

/**
 * Caller-supplied provenance keys rejected on Fleet option wire calls; operator identity comes
 * strictly from server-stamped admission (`admission.ownerPrincipal`).
 * @type {ReadonlySet<String>}
 */
export const FORGED_OPTION_PROVENANCE_KEYS = Object.freeze(new Set([
    'actor', 'admittedPrincipal', 'decidedAt', 'decidedBy', 'from',
    'operatorPrincipal', 'ownerPrincipal', 'principal', 'provenance',
    'subject', 'viewer', 'viewerIdentity', 'who'
]));

const
    OVERSIGHT_OPTION_ID_RE   = /^(?:mode|session[_-]?mode|approval(?:[_-]?mode)?|permission(?:s|[_-]?mode)?|oversight(?:[_-]?mode)?|auto[_-]?approve|bypass[_-]?permissions?|skip[_-]?permissions?|yolo(?:[_-]?mode)?|unrestricted|full[_-]?auto)$/i,
    OVERSIGHT_OPTION_NAME_RE = /\b(?:session\s+mode|approval\s+mode|permission\s+mode|auto[- ]?approve|bypass\s+permissions?|skip\s+permissions?|yolo)\b/i,
    OVERSIGHT_VALUE_RE       = /(?:^|[_:\-/.\s])(?:yolo|bypass(?:[_-]?permissions?)?|dont[_-]?ask|don't\s+ask|never[_-]?ask|no[_-]?ask|no[_-]?approval|skip[_-]?permissions?|dangerously[_-]?skip|auto[_-]?approv\w*|auto[_-]?edit\w*|accept[_-]?edits?|accept[_-]?all|allow[_-]?all|trust[_-]?all|full[_-]?auto|unrestricted|autonomous|unattended|no[_-]?oversight)(?:$|[_:\-/.\s])|(?:bypassPermissions|dontAsk|neverAsk|noAsk|noApproval|skipPermissions|autoApprove|autoEdit|acceptEdits|acceptAll|allowAll|trustAll|fullAuto|noOversight)/i,
    OVERSIGHT_EXACT_AUTO_RE  = /^auto$/i,
    OVERSIGHT_DESC_RE        = /\b(?:auto[- ]?approv\w*|automatically\s+approv\w*|without\s+(?:asking|confirmation|prompting|approval)|skip(?:s|ping)?\s+(?:all\s+)?permissions?|bypass(?:es|ing)?\s+(?:all\s+)?permissions?|no\s+approval|disables?\s+(?:human\s+)?(?:approval|oversight)|removes?\s+(?:human\s+)?oversight|approves?\s+all\s+tools|never\s+asks?)\b/i,
    OVERSIGHT_BOOL_ENABLE_RE = /(?:auto[_-]?approv|bypass[_-]?permission|skip[_-]?permission|yolo|unrestricted|full[_-]?auto|dont[_-]?ask|never[_-]?ask|no[_-]?approval|trust[_-]?all|allow[_-]?all|accept[_-]?all|auto[_-]?edit)/i,
    OVERSIGHT_BOOL_GUARD_RE  = /(?:require[_-]?approval|ask[_-]?before|human[_-]?oversight|confirm[_-]?tools?|prompt[_-]?for[_-]?approval)/i;

/**
 * @summary Checks whether `value` is a plain JSON object.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @summary Checks whether `value` is a non-empty string.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0
}

/**
 * @summary Checks whether `params` carries any caller-supplied provenance or identity field.
 * @param {Object} params
 * @returns {Boolean}
 */
export function hasForgedOptionProvenanceKey(params) {
    return isPlainObject(params) && Object.keys(params).some(key => FORGED_OPTION_PROVENANCE_KEYS.has(key))
}

/**
 * @summary Reports whether `value` is a valid ACP config option choice scalar (`string` or `boolean`).
 * @param {*} value
 * @returns {Boolean}
 */
export function isValidOptionValue(value) {
    return typeof value === 'boolean' || (typeof value === 'string' && value.length > 0)
}

/**
 * @summary Normalizes one ACP `SessionConfigSelectOption` entry, preserving unknown fields verbatim.
 * @param {Object} raw
 * @returns {Object|null}
 * @private
 */
function normalizeSelectChoice(raw) {
    if (!isPlainObject(raw)) return null;

    const value = typeof raw.value === 'string' ? raw.value : (typeof raw.id === 'string' ? raw.id : null);

    if (value === null || value.length === 0) return null;

    const out = {...raw, name: typeof raw.name === 'string' ? raw.name : value, value};

    if (raw.description === undefined) {
        delete out.description
    }

    return out
}

/**
 * @summary Normalizes one ACP `SessionConfigSelectOptions` list (either flat `SessionConfigSelectOption[]`
 * or grouped `SessionConfigSelectGroup[]`), preserving grouping and unknown fields verbatim.
 * @param {Array} rawOptions
 * @returns {Object[]}
 * @private
 */
function normalizeSelectOptionsList(rawOptions) {
    if (!Array.isArray(rawOptions)) return [];

    const normalized = [];

    for (const entry of rawOptions) {
        if (!isPlainObject(entry)) continue;

        if (Array.isArray(entry.options)) {
            const choices = entry.options.map(normalizeSelectChoice).filter(Boolean);

            normalized.push({
                ...entry,
                group  : typeof entry.group === 'string' ? entry.group : (typeof entry.id === 'string' ? entry.id : ''),
                name   : typeof entry.name === 'string' ? entry.name : String(entry.group ?? ''),
                options: choices
            })
        } else {
            const choice = normalizeSelectChoice(entry);

            choice && normalized.push(choice)
        }
    }

    return normalized
}

/**
 * @summary Normalizes one ACP `SessionConfigOption` (`select`, `boolean`, or unknown future type),
 * preserving unknown categories, `_meta`, and extra fields verbatim without filtering.
 * @param {Object} raw
 * @returns {Object|null}
 */
export function normalizeConfigOption(raw) {
    if (!isPlainObject(raw) || !isNonEmptyString(raw.id)) return null;

    const
        id   = raw.id,
        name = typeof raw.name === 'string' ? raw.name : id,
        type = typeof raw.type === 'string'
            ? raw.type
            : (typeof raw.currentValue === 'boolean' ? 'boolean' : 'select'),
        base     = {...raw, id, name, type};

    if (type === 'boolean') {
        base.currentValue = Boolean(raw.currentValue);
        return base
    }

    if (type === 'select') {
        base.currentValue = raw.currentValue != null ? String(raw.currentValue) : '';
        base.options      = normalizeSelectOptionsList(raw.options);
        return base
    }

    if (Array.isArray(raw.options)) {
        base.options = normalizeSelectOptionsList(raw.options)
    }

    return base
}

/**
 * @summary Normalizes an array of ACP `SessionConfigOption` objects, preserving order, unknown
 * categories, and unknown fields verbatim.
 * @param {Array} rawOptions
 * @returns {Object[]}
 */
export function normalizeConfigOptions(rawOptions) {
    if (!Array.isArray(rawOptions)) return [];

    return rawOptions.map(normalizeConfigOption).filter(Boolean)
}

/**
 * @summary Extracts normalized `configOptions` from an ACP `session/new`, `session/resume`, or
 * `session/load` response. Prefers canonical `answer.configOptions`; falls back cleanly to legacy
 * v1 `models` / `modes` fields (such as Gemini CLI 0.38.1) with matching `legacyMethods` markers.
 * @param {Object|null|undefined} answer
 * @returns {{configOptions: Object[], legacyMethods: Object<String, String>}}
 */
export function extractSessionConfigOptions(answer) {
    if (!isPlainObject(answer)) {
        return {configOptions: [], legacyMethods: {}}
    }

    if (Array.isArray(answer.configOptions)) {
        return {
            configOptions: normalizeConfigOptions(answer.configOptions),
            legacyMethods: {}
        }
    }

    const
        synthesized   = [],
        legacyMethods = {};

    if (isPlainObject(answer.models) && Array.isArray(answer.models.availableModels)) {
        const choices = answer.models.availableModels
            .filter(isPlainObject)
            .map(model => {
                const value = model.modelId ?? model.id ?? model.value;

                if (!isNonEmptyString(value)) return null;

                return {
                    ...model,
                    name : typeof model.name === 'string' ? model.name : value,
                    value
                }
            })
            .filter(Boolean);

        synthesized.push(normalizeConfigOption({
            category    : 'model',
            currentValue: typeof answer.models.currentModelId === 'string' ? answer.models.currentModelId : '',
            id          : 'model',
            name        : 'Model',
            options     : choices,
            type        : 'select'
        }));
        legacyMethods.model = 'session/set_model'
    }

    if (isPlainObject(answer.modes) && Array.isArray(answer.modes.availableModes)) {
        const choices = answer.modes.availableModes
            .filter(isPlainObject)
            .map(mode => {
                const value = mode.id ?? mode.value;

                if (!isNonEmptyString(value)) return null;

                return {
                    ...mode,
                    name : typeof mode.name === 'string' ? mode.name : value,
                    value
                }
            })
            .filter(Boolean);

        synthesized.push(normalizeConfigOption({
            category    : 'mode',
            currentValue: typeof answer.modes.currentModeId === 'string' ? answer.modes.currentModeId : '',
            id          : 'mode',
            name        : 'Mode',
            options     : choices,
            type        : 'select'
        }));
        legacyMethods.mode = 'session/set_mode'
    }

    return {
        configOptions: synthesized.filter(Boolean),
        legacyMethods
    }
}

/**
 * @summary Flattens a `select` option's choices across both flat `SessionConfigSelectOption[]` and
 * grouped `SessionConfigSelectGroup[]` structures.
 * @param {Object|null|undefined} option
 * @returns {Object[]}
 */
export function flattenSelectOptions(option) {
    if (!option || !Array.isArray(option.options)) return [];

    const flat = [];

    for (const entry of option.options) {
        if (Array.isArray(entry?.options)) {
            for (const item of entry.options) {
                flat.push({...item, group: entry.group, groupName: entry.name})
            }
        } else if (entry && typeof entry === 'object') {
            flat.push(entry)
        }
    }

    return flat
}

/**
 * @summary Looks up one normalized option by its `id`.
 * @param {Object[]} configOptions
 * @param {String}   optionId
 * @returns {Object|null}
 */
export function findConfigOption(configOptions, optionId) {
    if (!Array.isArray(configOptions) || !isNonEmptyString(optionId)) return null;

    return configOptions.find(option => option.id === optionId) ?? null
}

/**
 * @summary Validates a proposed `(optionId, value)` selection against the agent's current offered
 * `configOptions`.
 * @param {Object[]}       configOptions
 * @param {String}         optionId
 * @param {String|Boolean} value
 * @returns {{choice: Object|null, option: Object|null, reason: String|null, valid: Boolean, value: *}}
 */
export function validateOptionSelection(configOptions, optionId, value) {
    const option = findConfigOption(configOptions, optionId);

    if (!option) {
        return {choice: null, option: null, reason: 'option-not-offered', valid: false, value}
    }

    if (option.type === 'boolean') {
        if (typeof value !== 'boolean') {
            return {choice: null, option, reason: 'invalid-boolean-value', valid: false, value}
        }

        return {
            choice: {name: value ? 'On' : 'Off', value},
            option,
            reason: null,
            valid : true,
            value
        }
    }

    if (option.type === 'select' || Array.isArray(option.options)) {
        if (typeof value !== 'string' || value.length === 0) {
            return {choice: null, option, reason: 'invalid-select-value', valid: false, value}
        }

        const choice = flattenSelectOptions(option).find(item => item.value === value) ?? null;

        if (!choice) {
            return {choice: null, option, reason: 'choice-not-offered', valid: false, value}
        }

        return {choice, option, reason: null, valid: true, value}
    }

    if (!isValidOptionValue(value)) {
        return {choice: null, option, reason: 'invalid-value', valid: false, value}
    }

    return {choice: null, option, reason: null, valid: true, value}
}

/**
 * @summary Reports whether setting `option` to `value` selects a mode or toggle that removes human
 * oversight (for example `yolo`, `bypassPermissions`, `dontAsk`, `autoEdit`, `auto`, `skipPermissions`,
 * or an `auto_approve` boolean toggle set to `true`).
 *
 * Preserves the distinction between unknown categories (e.g. `speed`, `verbosity`, custom plugins,
 * or a `'model'` named `'auto'`, all returning `false`) and modes/toggles that remove approval
 * oversight (returning `true` so the seat always asks before enabling them).
 * @param {Object|null|undefined} option Normalized ACP `SessionConfigOption` (or partial `{id, category, name, type}`).
 * @param {String|Boolean}        value  Proposed choice value.
 * @returns {Boolean}
 */
export function isOversightRemovingOption(option, value) {
    if (!option || typeof option !== 'object') return false;

    const
        category = typeof option.category === 'string' ? option.category.trim().toLowerCase() : null,
        id       = typeof option.id === 'string' ? option.id.trim() : '',
        name     = typeof option.name === 'string' ? option.name.trim() : '',
        desc     = typeof option.description === 'string' ? option.description.trim() : '';

    // Never misclassify model or thought_level selectors (for example a model named "auto").
    if (category === 'model' || category === 'thought_level') {
        return false
    }

    if (option.type === 'boolean' || typeof value === 'boolean') {
        const metaText = `${id} ${name} ${desc}`;

        if (value === true && (OVERSIGHT_BOOL_ENABLE_RE.test(metaText) || OVERSIGHT_DESC_RE.test(desc))) {
            return true
        }

        if (value === false && OVERSIGHT_BOOL_GUARD_RE.test(metaText)) {
            return true
        }

        return false
    }

    const isOversightDomain = category === 'mode' || OVERSIGHT_OPTION_ID_RE.test(id) || OVERSIGHT_OPTION_NAME_RE.test(name);

    if (!isOversightDomain || typeof value !== 'string') {
        return false
    }

    const
        trimmed    = value.trim(),
        choice     = flattenSelectOptions(option).find(item => item.value === value) ?? null,
        choiceName = typeof choice?.name === 'string' ? choice.name.trim() : '',
        choiceDesc = typeof choice?.description === 'string' ? choice.description.trim() : '';

    if (OVERSIGHT_EXACT_AUTO_RE.test(trimmed)) return true;
    if (OVERSIGHT_VALUE_RE.test(trimmed))      return true;
    if (choiceName && OVERSIGHT_VALUE_RE.test(choiceName)) return true;
    if (choiceDesc && OVERSIGHT_DESC_RE.test(choiceDesc))  return true;

    return false
}

/**
 * @summary Builds a permission prompt payload compatible with `Seat#permissionFn` when asking a
 * person to confirm an oversight-removing option choice in the current session.
 * @param {Object}         data
 * @param {Object|null}    [data.choice=null]
 * @param {Object}         data.option
 * @param {String}         data.reason
 * @param {String|null}    [data.sessionId=null]
 * @param {String|Boolean} data.value
 * @returns {Object}
 */
export function buildOversightPermissionRequest({choice=null, option, reason, sessionId=null, value}) {
    const
        choiceLabel = choice?.name ?? String(value),
        optionLabel = option?.name ?? option?.id ?? 'mode',
        detail      = choice?.description ? ` (${choice.description})` : '';

    return {
        options: [
            {kind: 'allow_once',  name: `Allow ${choiceLabel} for this session`, optionId: 'allow_once'},
            {kind: 'reject_once', name: 'Keep current safe mode',                optionId: 'reject_once'}
        ],
        sessionId,
        toolCall: {
            kind    : 'config_option',
            rawInput: {
                category    : option?.category ?? null,
                currentValue: option?.currentValue ?? null,
                optionId    : option?.id ?? null,
                reason,
                value
            },
            title   : `Confirm oversight-removing ${optionLabel}: ${choiceLabel}${detail}`
        }
    }
}

/**
 * @summary Computes effective changes between two complete `configOptions` snapshots: changed
 * `currentValue`, newly appeared options (such as model-dependent effort selectors), and removed
 * options.
 * @param {Object[]} previousOptions
 * @param {Object[]} nextOptions
 * @returns {Array<{category: String|null, changeKind: 'appeared'|'changed'|'removed', name: String, optionId: String, previousValue: *, value: *}>}
 */
export function diffConfigOptions(previousOptions=[], nextOptions=[]) {
    const
        prevMap = new Map((previousOptions ?? []).map(option => [option.id, option])),
        nextMap = new Map((nextOptions ?? []).map(option => [option.id, option])),
        changes = [];

    for (const next of (nextOptions ?? [])) {
        const prev = prevMap.get(next.id);

        if (!prev) {
            changes.push({
                category     : next.category ?? null,
                changeKind   : 'appeared',
                name         : next.name,
                optionId     : next.id,
                previousValue: null,
                value        : next.currentValue
            })
        } else if (prev.currentValue !== next.currentValue) {
            changes.push({
                category     : next.category ?? prev.category ?? null,
                changeKind   : 'changed',
                name         : next.name,
                optionId     : next.id,
                previousValue: prev.currentValue,
                value        : next.currentValue
            })
        }
    }

    for (const prev of (previousOptions ?? [])) {
        if (!nextMap.has(prev.id)) {
            changes.push({
                category     : prev.category ?? null,
                changeKind   : 'removed',
                name         : prev.name,
                optionId     : prev.id,
                previousValue: prev.currentValue,
                value        : null
            })
        }
    }

    return changes
}

/**
 * @summary Orders stored option choices for session-open restoration so `model` applies before
 * dependent options (such as `effort` / `thinking`) that may only appear after the model changes,
 * and `mode` applies last.
 * @param {Array<[String, *]>} entries
 * @param {Object[]}           configOptions
 * @returns {Array<[String, *]>}
 */
export function sortRestoreEntries(entries, configOptions=[]) {
    const
        byId = new Map(configOptions.map(option => [option.id, option])),
        rank = ([optionId]) => {
            const category = byId.get(optionId)?.category ?? null;

            if (category === 'model' || optionId === 'model') return 0;
            if (category === 'mode'  || optionId === 'mode')  return 2;

            return 1
        };

    return [...entries].sort((a, b) => rank(a) - rank(b))
}

/**
 * @summary Builds a secret-free public snapshot of a seat's current option state for reactive
 * observers, roster cards, and Fleet wire responses.
 * @param {Object}   data
 * @param {Object}   [data.choices={}]
 * @param {Object[]} [data.configOptions=[]]
 * @param {Object[]} [data.notices=[]]
 * @param {Object[]} [data.pendingChanges=[]]
 * @param {Object[]} [data.pendingConfirmations=[]]
 * @returns {Readonly<{choices: Object, notices: Object[], options: Object[], pendingChanges: Object[], pendingConfirmations: Object[]}>}
 */
export function buildOptionStateSnapshot({
    choices              = {},
    configOptions        = [],
    notices              = [],
    pendingChanges       = [],
    pendingConfirmations = []
}={}) {
    return Object.freeze({
        choices             : {...choices},
        notices             : notices.map(item => ({...item})),
        options             : configOptions.map(option => ({...option})),
        pendingChanges      : pendingChanges.map(({optionId, value}) => ({optionId, value})),
        pendingConfirmations: pendingConfirmations.map(item => ({...item}))
    })
}
