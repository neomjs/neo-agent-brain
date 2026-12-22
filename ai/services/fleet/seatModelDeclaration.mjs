import {resolveHarnessSeatSetting} from '../../../src/fleet/contract/harnessTypes.mjs';

/**
 * A model id as harnesses name one: an alias (`opus`), a full id (`claude-opus-5-5`) or a provider path
 * (`kimi-code/k3`). The value reaches a command line and a TOML string, so nothing else gets through.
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
