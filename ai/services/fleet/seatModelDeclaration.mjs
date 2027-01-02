import {isSelfOwningHarness, resolveHarnessSeatSetting} from '../../../src/fleet/contract/harnessTypes.mjs';

/**
 * A model id as harnesses name one: an alias (`opus`), a full id (`claude-opus-5-5`) or a provider path
 * (`openai/gpt-5`). The value reaches a command line and a TOML string, so nothing else gets through.
 * @type {RegExp}
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * An effort level as harnesses name one (`max`, `xhigh`, `ultra`). The word stays open: a harness's levels can
 * differ per model, and its own catalog judges them.
 * @type {RegExp}
 */
const EFFORT_LEVEL = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * The smallest compact window Claude Code takes, in tokens. It caps a large one at the model's own window.
 * @type {Number}
 * @see https://code.claude.com/docs/en/settings-reference#autocompactwindow
 */
const MIN_COMPACT_WINDOW = 100000;

/**
 * Each declarable field with its check and the words a malformed value is refused with.
 * @type {Object[]}
 */
const FIELDS = [
    {key: 'model',           accepts: value => typeof value === 'string' && MODEL_ID.test(value),          expects: "one id as the harness names it, such as 'claude-opus-5-5', or null"},
    {key: 'reasoningEffort', accepts: value => typeof value === 'string' && EFFORT_LEVEL.test(value),      expects: "one id as the harness names it, such as 'max', or null"},
    {key: 'compactWindow',   accepts: value => Number.isSafeInteger(value) && value >= MIN_COMPACT_WINDOW, expects: `a whole number of tokens from ${MIN_COMPACT_WINDOW} up, or null`}
];

/**
 * The record fields an operator declares for a seat's harness, in the order the interface shows them.
 * @type {ReadonlyArray<String>}
 */
export const SEAT_DECLARATION_FIELDS = Object.freeze(FIELDS.map(({key}) => key));

/**
 * @summary Validates what an operator declares for a seat's harness: the model and reasoning effort it reads at
 * the next Start, and the compact window, how full a session's context gets before the harness compacts it. Each
 * field is set, or handed back with `null`: Fleet stops setting it, and the harness keeps whatever its own
 * configuration says. A field the intent does not name stays as it is. Capability is checked per field: Claude
 * Desktop accepts an effort and a window while its model stays app-owned.
 * @param {String} harnessType The seat's harness family once the change applies.
 * @param {Object} fields      The intent, read for the declarable fields only.
 * @returns {{model?: String|null, reasoningEffort?: String|null, compactWindow?: Number|null}} The fields the intent
 *     names, validated.
 * @throws {TypeError} On a malformed value, or on a value for a harness that takes none.
 */
export function normalizeSeatModelDeclaration(harnessType, fields) {
    const declaration = {};

    for (const {key, accepts, expects} of FIELDS) {
        if (!Object.hasOwn(fields, key)) continue;

        const value = fields[key];

        if (value !== null && !accepts(value)) {
            throw new TypeError(`'${key}' must be ${expects}.`)
        }

        if (value !== null && !resolveHarnessSeatSetting(harnessType, key)) {
            throw new TypeError(`a '${harnessType}' seat takes no declared ${key}: its harness chooses it itself.`)
        }

        declaration[key] = value
    }

    return declaration
}

/**
 * @summary Validates `acpAgent` and optional `acpVersion` fields for a self-owning harness definition.
 * Unknown or missing `acpAgent` refuses with the sorted list of known agent IDs from the ACP registry.
 * @param {Object}      options
 * @param {String}      options.method
 * @param {String}      options.harnessType
 * @param {*}           [options.acpAgent]
 * @param {*}           [options.acpVersion]
 * @param {Object}      options.acpRegistry
 * @param {Object|null} [options.existing=null]
 * @returns {{acpAgent?: String, acpVersion?: String|null}}
 */
export function validateAcpSeatDeclaration({method, harnessType, acpAgent, acpVersion, acpRegistry, existing = null}) {
    if (!isSelfOwningHarness(harnessType)) {
        if (acpAgent != null || acpVersion != null) {
            throw new TypeError(`FleetRegistryService.${method}: 'acpAgent' and 'acpVersion' are only valid for self-owning harness types.`)
        }
        return {}
    }

    const
        candidate = acpAgent !== undefined ? acpAgent : existing?.acpAgent,
        trimmed   = typeof candidate === 'string' ? candidate.trim() : '',
        knownIds  = (acpRegistry.listAgents?.()?.agents ?? [])
            .map(entry => entry?.id)
            .filter(entryId => typeof entryId === 'string' && entryId.length > 0)
            .sort();

    if (!trimmed || !knownIds.includes(trimmed)) {
        const listed = knownIds.length ? knownIds.join(', ') : '(none)';
        throw new Error(`FleetRegistryService.${method}: unknown acpAgent '${trimmed}'. Known agents: ${listed}.`)
    }

    const result = {acpAgent: trimmed};

    if (acpVersion !== undefined) {
        if (acpVersion === null) {
            result.acpVersion = null
        } else {
            const version = typeof acpVersion === 'string' ? acpVersion.trim() : '';

            if (!version || version === '.' || version === '..' || /[/\\\0\u0000-\u001f\u007f]/.test(version)) {
                throw new TypeError(`FleetRegistryService.${method}: 'acpVersion' must be a non-empty version string without path separators.`)
            }

            result.acpVersion = version
        }
    }

    return result
}

/**
 * @summary Applies validated ACP agent/version fields onto a registry definition during
 * `configureAgent`, clearing ACP fields when switching to a non-self-owning harness and clearing
 * any previous `sessionId` and omitted `acpVersion` pin whenever `acpAgent` changes.
 * @param {Object} def
 * @param {Object} options
 * @param {Object} options.existing
 * @param {String} options.nextHarnessType
 * @param {Object} options.acpFields
 */
export function applyAcpSeatConfigureFields(def, {acpFields, existing, nextHarnessType}) {
    if (!isSelfOwningHarness(nextHarnessType)) {
        delete def.acpAgent;
        delete def.acpVersion;
        delete def.legacyHarnessType;
        delete def.sessionId;
        return
    }

    if (existing.acpAgent && existing.acpAgent !== acpFields.acpAgent) {
        delete def.legacyHarnessType;
        delete def.sessionId;
        delete def.acpVersion
    }

    def.acpAgent = acpFields.acpAgent;

    if (Object.hasOwn(acpFields, 'acpVersion')) {
        acpFields.acpVersion === null ? delete def.acpVersion : def.acpVersion = acpFields.acpVersion
    }
}
