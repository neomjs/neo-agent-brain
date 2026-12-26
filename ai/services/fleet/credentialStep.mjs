/**
 * @module ai/services/fleet/credentialStep
 * @summary The first run's credential step as pure data: from a consented preset and the operator's
 * credential files it composes the host effects — the secret files to write (owner-only) and the
 * `_FILE` env values the plane's profile consumes — and refuses BEFORE anything is written when the
 * preset's env set names a key the profile does not read or a leaf `configBase` does not declare.
 *
 * Custody is by reference: the plane credential (the operator's PAT) becomes the admission token file
 * the profile mounts as `mcp-auth-token` (bootstrap PAT and healthcheck token, one class), the Fleet's
 * own plane bearer (`fleet-plane-token`) must be supplied explicitly by the operator — no `AuthService`
 * mode accepts a locally minted hex secret, and `github-pat` mode rejects any non-PAT with HTTP 401 —
 * and a hosted preset's provider key becomes the `gemini-api-key` secret
 * read through the `GEMINI_API_KEY_FILE` leaf (chat and embeddings) and the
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
    admissionToken : 'mcp-auth-token',
    fleetPlaneToken: 'fleet-plane-token',
    geminiApiKey   : 'gemini-api-key'
});

/**
 * Where the profile mounts the secrets inside the containers (its `secrets:` entries).
 * @type {Object}
 */
export const SECRET_MOUNTS = Object.freeze({
    geminiApiKey: '/run/secrets/gemini-api-key'
});

const
    COMPOSE_AUTH_MODE = /^\s*(?:-\s*)?NEO_AUTH_MODE\s*[:=]\s*(?:\$\{NEO_AUTH_MODE:-([^}]+)\}|["']?([a-z0-9-]+)["']?)(?:\s+#.*)?\s*$/,
    text              = value => typeof value === 'string' ? value.trim() : '';

/**
 * @summary The effective `NEO_AUTH_MODE` a profile's Compose files declare in order (last assignment wins).
 * @param {String[]} composeTexts The profile's Compose files, in order.
 * @returns {String|null} The declared auth mode, or `null` when none is declared.
 */
export function profileAuthMode(composeTexts) {
    let mode = null;

    for (const content of composeTexts ?? []) {
        for (const line of String(content ?? '').split('\n')) {
            const match = COMPOSE_AUTH_MODE.exec(line);

            if (match) {
                mode = (match[1] ?? match[2]).trim();
            }
        }
    }

    return mode;
}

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
 * the order it writes them: the admission token and the Fleet plane bearer always, the provider key
 * when the preset requires one. One list for the composer that writes the set and the observer that
 * looks for it, so "the secret files exist" means the whole set and never any one file.
 * @param {Object|null} preset The consented preset; `null` names the files every plane needs.
 * @returns {String[]} File names.
 */
export function secretFileNames(preset) {
    return [SECRET_FILES.admissionToken, SECRET_FILES.fleetPlaneToken, ...(requiresProviderKey(preset) ? [SECRET_FILES.geminiApiKey] : [])];
}

/**
 * @summary Composes the secret-file env entries for a preset without reading credential values.
 * @param {Object} options
 * @param {Object|null} options.preset
 * @param {String}      options.secretsDir
 * @returns {Object}
 */
export function credentialEnvEntries({preset, secretsDir}) {
    const entries = {
        NEO_MCP_AUTH_TOKEN_FILE   : path.join(secretsDir, SECRET_FILES.admissionToken),
        NEO_FLEET_PLANE_TOKEN_FILE: path.join(secretsDir, SECRET_FILES.fleetPlaneToken)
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
 * @summary Composes the credential effects for a consented preset. Pure: nothing is read or written.
 * Refuses before composing any file when `fleetPlaneToken` is absent — no `AuthService` mode accepts
 * a locally minted hex secret (in `github-pat` mode `mc-server` validates every bearer against
 * GitHub `/user` and answers HTTP 401).
 * @param {Object} options
 * @param {Object} options.preset                  The consented preset (`requires` decides whether a provider key is needed).
 * @param {String} options.pat                     The plane credential's value (read by the caller from the operator's file).
 * @param {String} [options.fleetPlaneToken='']    The Fleet service's plane credential (e.g. a GitHub PAT matching `NEO_AGENT_IDENTITY`).
 * @param {String} [options.providerKey='']        The provider key's value (hosted presets).
 * @param {String} options.secretsDir              The host state root's secrets directory (absolute).
 * @param {String} [options.authMode='github-pat'] The plane's effective `NEO_AUTH_MODE`.
 * @returns {{secretFiles: Object[], envEntries: Object, refusals: String[]}} `secretFiles` `[{path, content, role}]`; `envEntries` the `_FILE` values; `refusals` non-empty when an input is missing.
 */
export function composeCredentialEffects({preset, pat, fleetPlaneToken = '', providerKey = '', secretsDir, authMode = 'github-pat'}) {
    const
        refusals = [],
        mode     = text(authMode) || 'github-pat';

    if (typeof secretsDir !== 'string' || !path.isAbsolute(secretsDir)) {
        refusals.push('secretsDir must be an absolute path');
    }

    if (!text(pat)) {
        refusals.push('the plane credential (PAT) is empty');
    }

    if (!text(fleetPlaneToken)) {
        refusals.push(
            mode === 'github-pat'
                ? "the Fleet plane GitHub PAT (fleetPlaneToken) is missing: in 'github-pat' mode mc-server validates every bearer against GitHub /user and returns HTTP 401 for any minted token; supply a GitHub PAT matching fleet-server's NEO_AGENT_IDENTITY (--fleet-plane-token <file>)"
                : `the Fleet plane credential (fleetPlaneToken) is missing: '${mode}' mode does not accept a locally minted shared secret (mc-server rejects it with HTTP 401); supply an explicit Fleet plane credential (--fleet-plane-token <file>)`
        );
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
        admissionPath  = path.join(secretsDir, SECRET_FILES.admissionToken),
        fleetTokenPath = path.join(secretsDir, SECRET_FILES.fleetPlaneToken),
        secretFiles    = [
            {path: admissionPath, content: text(pat), role: 'admissionToken'},
            {path: fleetTokenPath, content: text(fleetPlaneToken), role: 'fleetPlaneToken'}
        ],
        envEntries     = credentialEnvEntries({preset, secretsDir});

    if (needsProviderKey) {
        secretFiles.push({path: path.join(secretsDir, SECRET_FILES.geminiApiKey), content: text(providerKey), role: 'geminiApiKey'});
    }

    return {secretFiles, envEntries, refusals: []};
}
