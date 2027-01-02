/**
 * @module ai/services/fleet/acp/optionStore
 * @summary Durable per-seat atomic JSON persistence for ACP config-option choices (`options.json`).
 *
 * Each seat stores its choices inside the folder its lifecycle names (`Seat#optionsDir`), written
 * atomically with owner-only permissions (`0o700` dir / `0o600` file) and redacted through the shared
 * credential redactor.
 */

import fs                    from 'node:fs';
import path                  from 'node:path';
import {writeFileAtomicSync} from '../../shared/atomicFileWrite.mjs';
import {isValidOptionValue}  from './optionHelpers.mjs';
import {redactValue}         from './transcriptParts.mjs';

const
    DIR_MODE     = 0o700,
    FILE_MODE    = 0o600,
    STORE_FILE   = 'options.json',
    STORE_SCHEMA = 1;

/**
 * @summary The path of a seat's option store, or `null` for a seat without a folder, which keeps no choices.
 * @param {String|null} [optionsDir=null]
 * @returns {String|null}
 */
export function resolveSeatOptionsPath(optionsDir=null) {
    return optionsDir ? path.resolve(optionsDir, STORE_FILE) : null
}

/**
 * @summary Loads persisted per-seat option choices from `filePath`, returning an empty record if
 * the file is missing, unreadable, or corrupt.
 * @param {String|null} filePath
 * @returns {{choices: Object<String, String|Boolean>, schema: Number, updatedAt: String|null}}
 */
export function loadSeatOptions(filePath) {
    const empty = {choices: {}, schema: STORE_SCHEMA, updatedAt: null};

    if (!filePath || !fs.existsSync(filePath)) return empty;

    let parsed;

    try {
        parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    } catch {
        return empty
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== STORE_SCHEMA) {
        return empty
    }

    const
        rawChoices = parsed.choices,
        choices    = {};

    if (rawChoices && typeof rawChoices === 'object' && !Array.isArray(rawChoices)) {
        for (const [key, value] of Object.entries(rawChoices)) {
            if (typeof key === 'string' && key.length > 0 && isValidOptionValue(value)) {
                choices[key] = value
            }
        }
    }

    return {
        choices,
        schema   : STORE_SCHEMA,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
    }
}

/**
 * @summary Atomically writes a seat's persisted option choices to `filePath` (`0o700` dir, `0o600` file),
 * redacting any credential-shaped values before writing.
 * @param {String|null}                    filePath
 * @param {Object<String, String|Boolean>} choices
 * @returns {Boolean} `true` if persisted, `false` when `filePath` is null.
 */
export function saveSeatOptions(filePath, choices={}) {
    if (!filePath) return false;

    const
        dir     = path.dirname(filePath),
        cleaned = {};

    for (const [key, value] of Object.entries(choices ?? {})) {
        if (typeof key === 'string' && key.length > 0 && isValidOptionValue(value)) {
            cleaned[key] = value
        }
    }

    fs.mkdirSync(dir, {mode: DIR_MODE, recursive: true});

    try {
        fs.chmodSync(dir, DIR_MODE)
    } catch {
        // Ignore chmod failure on read-only parent mounts
    }

    const payload = redactValue({
        choices  : cleaned,
        schema   : STORE_SCHEMA,
        updatedAt: new Date().toISOString()
    });

    writeFileAtomicSync(filePath, JSON.stringify(payload, null, 2), {mode: FILE_MODE});

    return true
}
