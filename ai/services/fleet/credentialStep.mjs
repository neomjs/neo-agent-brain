/**
 * @module ai/services/fleet/credentialStep
 * @summary The first run's credential step as pure data: from a consented preset and the operator's
 * credential files it composes the host effects — the secret files to write (owner-only) and the
 * `_FILE` env values the plane's profile consumes — and refuses BEFORE anything is written when the
 * preset's env set names a key the profile does not read or a leaf `configBase` does not declare.
 *
 * Custody is by reference: the plane credential (the operator's PAT) becomes the admission token file
 * the profile mounts as `mcp-auth-token` (bootstrap PAT and healthcheck token, one class), the Fleet
 * wake push lane stays honestly unarmed on one-PAT setups (`NEO_FLEET_PLANE_TOKEN_FILE=/dev/null` and
 * empty `NEO_FLEET_WAKE_SELF_BASE=`), and a hosted preset's provider key becomes the `gemini-api-key`
 * secret read through the `GEMINI_API_KEY_FILE` leaf (chat and embeddings) and the
 * `NEO_OPENAI_COMPATIBLE_API_KEY_FILE` leaf (graph generation, through Gemini's OpenAI-compatible
 * endpoint). No value crosses the env set, the record or a log — the env set carries paths, and the
 * host-effect receipts carry digests and paths.
 */

import path                                                                                from 'node:path';
import {declaredEnvBindings, profileInputs, unconsumedPresetEnvKeys, unknownPresetEnvKeys} from './placementPresets.mjs';

/**
 * The secret files the step writes under the host state root's secrets directory, by role.
 * @type {Object}
 */
export const SECRET_FILES = Object.freeze({
    admissionToken: 'mcp-auth-token',
    geminiApiKey  : 'gemini-api-key'
});

/**
 * Where the profile mounts the secrets inside the containers (its `secrets:` entries).
 * @type {Object}
 */
export const SECRET_MOUNTS = Object.freeze({
    geminiApiKey: '/run/secrets/gemini-api-key'
});

const text = value => typeof value === 'string' ? value.trim() : '';

/**
 * @summary Refuses a preset whose env set the profile would not honour — before any file is written.
 * @param {Object} options
 * @param {Object}   options.preset
 * @param {String}   options.configSource  The text of `ai/configBase.mjs`.
 * @param {String[]} options.composeTexts  The profile's Compose files, in order.
 * @returns {String[]} The refusal reasons; empty when the preset is honoured.
 */
export function presetEnvRefusals({preset, configSource, composeTexts}) {
    const
        declared = declaredEnvBindings(configSource),
        profile  = profileInputs(composeTexts),
        leafOnly = {...preset, env: Object.fromEntries(Object.entries(preset?.env ?? {}).filter(([key]) => !profile.mappings.has(key) && !profile.bareInputs.has(key)))};

    return [
        ...unconsumedPresetEnvKeys(preset, profile, declared),
        ...unknownPresetEnvKeys(leafOnly, declared).map(key => `${key}: not a binding configBase declares`)
    ];
}

const requiresProviderKey = preset => Array.isArray(preset?.requires) && preset.requires.includes('providerKey');

/**
 * @summary The secret files a preset's `write-secrets` effect leaves under the secrets directory, in
 * the order it writes them: the admission token always, and the provider key when the preset requires
 * one. One list for the composer that writes the set and the observer that looks for it, so "the
 * secret files exist" means the whole set and never any one file.
 * @param {Object|null} preset The consented preset; `null` names the files every plane needs.
 * @returns {String[]} File names.
 */
export function secretFileNames(preset) {
    return [SECRET_FILES.admissionToken, ...(requiresProviderKey(preset) ? [SECRET_FILES.geminiApiKey] : [])];
}

/**
 * @summary Composes the credential env entries for a preset without reading credential values: the
 * admission token path, `/dev/null` plus empty `NEO_FLEET_WAKE_SELF_BASE` so one-PAT setups boot
 * with the wake push lane honestly unarmed, and the hosted provider key mounts when required.
 * @param {Object} options
 * @param {Object|null} options.preset
 * @param {String}      options.secretsDir
 * @returns {Object}
 */
export function credentialEnvEntries({preset, secretsDir}) {
    const entries = {
        NEO_MCP_AUTH_TOKEN_FILE   : path.join(secretsDir, SECRET_FILES.admissionToken),
        NEO_FLEET_PLANE_TOKEN_FILE: '/dev/null',
        NEO_FLEET_WAKE_SELF_BASE  : ''
    };

    if (requiresProviderKey(preset)) {
        entries.NEO_GEMINI_API_KEY_FILE            = path.join(secretsDir, SECRET_FILES.geminiApiKey);
        entries.GEMINI_API_KEY_FILE                = SECRET_MOUNTS.geminiApiKey;
        // the graph lane reads the same mount: Gemini's OpenAI-compatible endpoint takes the same key
        entries.NEO_OPENAI_COMPATIBLE_API_KEY_FILE = SECRET_MOUNTS.geminiApiKey;
    }

    return entries;
}

/**
 * @summary Composes the credential effects for a consented preset without minting a Fleet plane token.
 * Pure: nothing is read or written.
 * @param {Object} options
 * @param {Object} options.preset        The consented preset (`requires` decides whether a provider key is needed).
 * @param {String} options.pat           The plane credential's value (read by the caller from the operator's file).
 * @param {String} [options.providerKey] The provider key's value (hosted presets).
 * @param {String} options.secretsDir    The host state root's secrets directory (absolute).
 * @returns {{secretFiles: Object[], envEntries: Object, refusals: String[]}} `secretFiles` `[{path, content, role}]`; `envEntries` the `_FILE` and wake-lane values; `refusals` non-empty when an input is missing.
 */
export function composeCredentialEffects({preset, pat, providerKey = '', secretsDir}) {
    const refusals = [];

    if (typeof secretsDir !== 'string' || !path.isAbsolute(secretsDir)) {
        refusals.push('secretsDir must be an absolute path');
    }

    if (!text(pat)) {
        refusals.push('the plane credential (PAT) is empty');
    }

    const needsProviderKey = requiresProviderKey(preset);

    if (needsProviderKey && !text(providerKey)) {
        refusals.push(`the '${preset.id}' preset requires a provider key and none was given`);
    }

    if (!needsProviderKey && text(providerKey)) {
        refusals.push(`the '${preset?.id}' preset takes no provider key; refusing to write one`);
    }

    if (refusals.length > 0) {
        return {secretFiles: [], envEntries: {}, refusals};
    }

    const
        secretFiles = [{path: path.join(secretsDir, SECRET_FILES.admissionToken), content: text(pat), role: 'admissionToken'}],
        envEntries  = credentialEnvEntries({preset, secretsDir});

    if (needsProviderKey) {
        secretFiles.push({path: path.join(secretsDir, SECRET_FILES.geminiApiKey), content: text(providerKey), role: 'geminiApiKey'});
    }

    return {secretFiles, envEntries, refusals: []};
}
