/**
 * @module ai/services/fleet/acp/optionHelpers
 * @summary Pure ACP session config-option normalization, validation, diffing, runtime harmless-change
 * gating, and startup-restore oversight classification helpers. Supports both `select` (flat and
 * grouped `SessionConfigSelectGroup`) and `boolean` config options, preserves unknown categories
 * and fields verbatim, gates runtime changes via a tight harmless allowlist, and guards startup
 * restoration against explicitly unsafe bypass modes. Zero I/O or Neo/AiConfig imports.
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

/**
 * Canonical normalized mode identifiers known to keep asking for approval on mutating actions
 * (or stay read-only). On runtime option changes, only `model`, `thought_level` / reasoning-effort,
 * and `mode` targets in this allowlist (without bypass signals in their choice label or description)
 * apply without explicit confirmation; everything else requires confirmation.
 * @type {ReadonlySet<String>}
 */
export const KNOWN_ASKING_MODES = Object.freeze(new Set([
    'architect', 'ask', 'build', 'code', 'default', 'edit',
    'plan', 'read-only', 'readonly', 'review', 'safe', 'supervised'
]));

const
    FREE_OPTION_CATEGORIES = Object.freeze(new Set([
        'model', 'reasoning-effort', 'thought-level'
    ])),
    FREE_UNCATEGORIZED_IDS = Object.freeze(new Set([
        'effort', 'model', 'reasoning-effort', 'thinking', 'thought-level'
    ])),
    BYPASS_TOKEN_RE = /(?:^|-)(?:yolo|brave(?:-mode)?|danger(?:ous(?:ly)?)?(?:-mode)?|unsafe|bypass(?:-(?:permissions?|safety|confirm\w*|approval\w*))?|dont-ask|never-ask|no-(?:ask|approval|confirm\w*|prompt\w*|oversight|guard|sandbox)|disable-(?:sandbox|safety|oversight|approval|confirm\w*)|skip-(?:permissions?|confirm\w*|approval\w*|checks?)|auto-(?:approv\w*|edit\w*|accept\w*|run|exec\w*|confirm\w*)|accept-(?:edits?|all)|allow-all|always-(?:allow|approv\w*|accept)|trust-all|full-auto|unrestricted|autonomous|unattended|permissionless|god-mode)(?:$|-)/,
    BYPASS_DESC_RE  = /\b(?:auto[- ]?(?:approv\w*|accept\w*|confirm\w*|run|exec\w*)|automatically\s+(?:approv\w*|accept\w*|confirm\w*|run\w*|execut\w*)|without\s+(?:asking|confirmation|confirming|prompting|approval|user\s+(?:input|confirmation|approval|oversight)|human\s+(?:review|oversight|approval))|(?:skip|bypass|disable|remove|omit|suppress|turn\s+off)\w*\s+(?:all\s+)?(?:permission|approval|confirmation|safety|oversight|guard|prompt|review)\w*|(?:no|zero)\s+(?:permission|approval|confirmation|oversight|safety)(?:\s+(?:check|prompt|gate|required)\w*)?|(?:approv|allow|accept|run|execut)\w*\s+(?:all|every|any|potentially\s+destructive)\s+(?:tool|command|action|edit|operation)s?|never\s+(?:ask|prompt|confirm)\w*|unrestricted\s+(?:access|execution|tool|mode)|unattended\s+(?:execution|mode)|brave\s+mode)\b/i,
    GUARD_TOKEN_RE  = /(?:^|-)(?:require-(?:approval|confirm\w*|permission\w*)|ask-(?:before|first)|human-oversight|confirm-(?:tools?|actions?|commands?|edits?)|prompt-for-(?:approval|permission\w*)|safe-mode|read-only|sandbox(?:-enabled)?)(?:$|-)/,
    GUARD_DESC_RE   = /\b(?:require\w*\s+(?:user\s+|human\s+)?(?:approval|confirmation|permission)|ask\w*\s+(?:before|for)\s+(?:running|executing|approval|confirmation|permission)|prompt\w*\s+for\s+(?:approval|confirmation|permission)|read[- ]?only\s+mode)\b/i;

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
 * @summary Normalizes an option category, id, or mode identifier for exact allowlist lookup
 * (splitting camelCase boundaries, lowercasing, and folding whitespace/underscores to hyphens
 * without stripping arbitrary punctuation).
 * @param {String} value
 * @returns {String}
 * @private
 */
function normalizeOptionKey(value) {
    return value
        .trim()
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/[\s_]+/g, '-')
}

/**
 * @summary Normalizes an identifier or label into hyphen-delimited lowercase tokens for startup
 * bypass/guard token matching.
 * @param {String} value
 * @returns {String}
 * @private
 */
function normalizeTokenText(value) {
    return value
        .trim()
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .toLowerCase()
        .replace(/['’]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
}

/**
 * @summary Reports whether the selected vendor choice entry carries an explicit oversight-bypass
 * signal in its display name or description.
 * @param {Object} option
 * @param {String} value
 * @returns {Boolean}
 * @private
 */
function hasBypassChoiceSignal(option, value) {
    const
        choice     = flattenSelectOptions(option).find(item => item.value === value) ?? null,
        choiceName = typeof choice?.name === 'string' ? choice.name.trim() : '',
        choiceDesc = typeof choice?.description === 'string' ? choice.description.trim() : '';

    if (choiceName && BYPASS_TOKEN_RE.test(normalizeTokenText(choiceName))) return true;
    if (choiceDesc && BYPASS_DESC_RE.test(choiceDesc))                     return true;

    return false
}

/**
 * @summary Runtime harmless-allowlist gate for `setSeatOption`: reports whether changing `option`
 * to `value` requires explicit person confirmation (`confirmed: true`).
 *
 * Only changes known to be harmless pass without confirmation:
 * - `model` selections (`category: 'model'` or uncategorized `id: 'model'`),
 * - `thought_level` / reasoning-effort selections (`category` in `thought_level` /
 *   `reasoning_effort`, or uncategorized `id` in `effort` / `thinking` / `thought_level` /
 *   `reasoning_effort`),
 * - `mode` selections targeting a value in {@link KNOWN_ASKING_MODES} whose vendor choice name and
 *   description do not signal an oversight bypass.
 *
 * Every other option change — including all booleans, uncategorized policy options (such as
 * `approval_policy: 'never'` or `ask_first: false`), unknown categories, and unknown mode values —
 * fails closed and requires confirmation.
 * @param {Object|null|undefined} option Normalized ACP `SessionConfigOption` (or partial `{id, category, name, type}`).
 * @param {String|Boolean}        value  Proposed choice value.
 * @returns {Boolean}
 */
export function requiresOptionConfirmation(option, value) {
    if (!option || typeof option !== 'object') return true;
    if (option.type === 'boolean' || typeof value !== 'string' || value.trim().length === 0) return true;

    const
        category = typeof option.category === 'string' && option.category.trim().length > 0
            ? normalizeOptionKey(option.category)
            : null,
        id       = typeof option.id === 'string' && option.id.trim().length > 0
            ? normalizeOptionKey(option.id)
            : '';

    if (category) {
        if (FREE_OPTION_CATEGORIES.has(category)) return false;

        if (category === 'mode') {
            if (!KNOWN_ASKING_MODES.has(normalizeOptionKey(value))) return true;

            return hasBypassChoiceSignal(option, value)
        }

        return true
    }

    if (FREE_UNCATEGORIZED_IDS.has(id)) return false;

    if (id === 'mode') {
        if (!KNOWN_ASKING_MODES.has(normalizeOptionKey(value))) return true;

        return hasBypassChoiceSignal(option, value)
    }

    return true
}

/**
 * @summary Startup-restore oversight classifier: reports whether a previously saved choice is an
 * explicitly unsafe oversight-removing mode or toggle that must not be auto-applied on session open
 * (for example `yolo`, `bypassPermissions`, `dontAsk`, `autoEdit`, `mode: 'auto'`, `brave_mode: true`,
 * or disabling a confirmation guard).
 *
 * Unknown person-chosen mode names without explicit bypass signals (for example a vendor's asking
 * mode `approve` when its agent default is `auto`) return `false` so startup restoration never drops
 * a seat onto a looser agent default. Live runtime changes use {@link requiresOptionConfirmation}
 * instead.
 * @param {Object|null|undefined} option Normalized ACP `SessionConfigOption` (or partial `{id, category, name, type}`).
 * @param {String|Boolean}        value  Saved choice value being considered for startup restore.
 * @returns {Boolean}
 */
export function isOversightRemovingOption(option, value) {
    if (!option || typeof option !== 'object') return false;

    const
        category = typeof option.category === 'string' && option.category.trim().length > 0
            ? normalizeOptionKey(option.category)
            : null,
        id       = typeof option.id === 'string' ? option.id.trim() : '',
        name     = typeof option.name === 'string' ? option.name.trim() : '',
        desc     = typeof option.description === 'string' ? option.description.trim() : '';

    // Never hold back saved model or reasoning-effort choices on restore (for example a model named "auto").
    if (category && FREE_OPTION_CATEGORIES.has(category)) {
        return false
    }

    if (option.type === 'boolean' || typeof value === 'boolean') {
        const
            idNameTokens = normalizeTokenText(`${id} ${name}`),
            isGuard      = GUARD_TOKEN_RE.test(idNameTokens) || Boolean(desc && GUARD_DESC_RE.test(desc)),
            isExplicit   = BYPASS_TOKEN_RE.test(idNameTokens) || Boolean(desc && BYPASS_DESC_RE.test(desc));

        if (value === true && isExplicit) return true;
        if (value === false && isGuard)   return true;

        return false
    }

    if (typeof value !== 'string') {
        return false
    }

    const
        normId    = normalizeOptionKey(id),
        normValue = normalizeTokenText(value),
        isMode    = category === 'mode' || (!category && normId === 'mode');

    if (isMode && normValue === 'auto')      return true;
    if (BYPASS_TOKEN_RE.test(normValue))     return true;
    if (hasBypassChoiceSignal(option, value)) return true;

    return false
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
