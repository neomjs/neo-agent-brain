import fs   from 'node:fs';
import path from 'node:path';
import {
    buildSeatTokenRegistry,
    mintSeatToken,
    readSeatTokenRegistry,
    writeSeatTokenRegistry
} from '../../mcp/server/shared/helpers/seatToken.mjs';
import {withFileMutex} from '../shared/fileMutex.mjs';

/**
 * @module ai/services/fleet/ownModeSeatTokenProvisioner
 * @summary Mutex-serialized seat-token registry bootstrap and per-seat token provisioning for
 * locally supervised own-mode Memory Core and Knowledge Base servers. Zero Neo imports so
 * host-edge launchers and entrypoints can ensure or mint seat credentials without loading Neo.
 */

/**
 * @summary Validates a required non-empty string parameter.
 * @param {*} value Candidate string value.
 * @param {String} name Parameter name for diagnostics.
 * @param {String} caller Public caller name.
 * @returns {String} Validated non-empty string.
 * @private
 */
function assertNonEmptyString(value, name, caller) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${caller}: '${name}' must be a non-empty string.`)
    }

    return value
}

/**
 * @summary Reads and validates an existing registry, failing closed on mismatched `planeId`.
 * @param {String} registryPath Registry file path.
 * @param {String} planeId Expected plane identifier.
 * @param {String} caller Public caller name.
 * @returns {Object} Parsed registry document.
 * @private
 */
function readValidatedRegistryForPlane(registryPath, planeId, caller) {
    const existing = readSeatTokenRegistry(registryPath);

    if (existing.planeId !== planeId) {
        throw new Error(`${caller}: registry at "${registryPath}" belongs to plane "${existing.planeId}", expected "${planeId}" (wrong planeId).`)
    }

    return existing
}

/**
 * @summary Ensures a seat-token registry exists on disk at `registryPath` for `planeId`, creating
 * a generation-1 empty registry under file-mutex isolation when missing and failing closed on
 * corrupt documents or mismatched `planeId`.
 * @param {Object} options
 * @param {String} options.registryPath Absolute or resolved path to the seat-token registry JSON file.
 * @param {String} options.planeId Canonical plane identifier (`AiConfig.plane.id`).
 * @returns {Promise<{created: Boolean, registry: Object}>}
 */
export async function ensureOwnModeSeatTokenRegistry({registryPath, planeId} = {}) {
    const caller = 'ownModeSeatTokenProvisioner.ensureOwnModeSeatTokenRegistry';

    assertNonEmptyString(registryPath, 'registryPath', caller);
    assertNonEmptyString(planeId, 'planeId', caller);

    fs.mkdirSync(path.dirname(registryPath), {recursive: true});

    const {result} = await withFileMutex(registryPath, async () => {
        if (fs.existsSync(registryPath)) {
            return {created: false, registry: readValidatedRegistryForPlane(registryPath, planeId, caller)}
        }

        const registry = buildSeatTokenRegistry({planeId, generation: 1, rows: []});

        writeSeatTokenRegistry(registryPath, registry);

        return {created: true, registry}
    });

    return result
}

/**
 * @summary Mints and persists a seat-token row for `agentIdentityNodeId` under `registryPath`,
 * preserving sibling seats' current rows, rotating any prior token for the same subject into
 * `previousGenerationHashes`, and incrementing the registry generation atomically under mutex.
 * @param {Object} options
 * @param {String} options.registryPath Absolute or resolved path to the seat-token registry JSON file.
 * @param {String} options.planeId Canonical plane identifier (`AiConfig.plane.id`).
 * @param {String} options.agentIdentityNodeId Canonical `AGENT_IDENTITY:@…` graph node id.
 * @param {String} [options.now] Optional ISO timestamp override for deterministic tests.
 * @returns {Promise<{token: String, agentIdentityNodeId: String, planeId: String, generation: Number}>}
 */
export async function provisionOwnModeSeatToken({registryPath, planeId, agentIdentityNodeId, now} = {}) {
    const caller = 'ownModeSeatTokenProvisioner.provisionOwnModeSeatToken';

    assertNonEmptyString(registryPath, 'registryPath', caller);
    assertNonEmptyString(planeId, 'planeId', caller);
    assertNonEmptyString(agentIdentityNodeId, 'agentIdentityNodeId', caller);

    fs.mkdirSync(path.dirname(registryPath), {recursive: true});

    const {result} = await withFileMutex(registryPath, async () => {
        const existing         = fs.existsSync(registryPath) ? readValidatedRegistryForPlane(registryPath, planeId, caller) : null;
        const generation       = existing ? existing.generation + 1 : 1;
        const previousRegistry = existing ?? null;
        const priorRows        = existing ? existing.rows.filter(row => row.agentIdentityNodeId !== agentIdentityNodeId) : [];
        const {token, row}     = mintSeatToken({agentIdentityNodeId, ...(now ? {now} : {})});
        const nextRegistry     = buildSeatTokenRegistry({
            planeId,
            generation,
            rows: [...priorRows, row],
            previousRegistry
        });

        writeSeatTokenRegistry(registryPath, nextRegistry);

        return {
            token,
            agentIdentityNodeId,
            planeId,
            generation: nextRegistry.generation
        }
    });

    return result
}

/**
 * @summary Builds a `provisionPlaneCredential` callback bound to one own-mode seat-token registry
 * and plane identity for injection into `FleetManager` / `startAgentProvisioned`.
 * @param {Object} options
 * @param {String} options.registryPath Absolute or resolved path to the seat-token registry JSON file.
 * @param {String} options.planeId Canonical plane identifier (`AiConfig.plane.id`).
 * @param {String|Function} [options.now] Optional ISO timestamp or clock function for deterministic tests.
 * @returns {Function} `async ({agentIdentityNodeId}) => Promise<String>` returning the raw minted token.
 */
export function createOwnModeSeatTokenProvisioner({registryPath, planeId, now} = {}) {
    const caller = 'ownModeSeatTokenProvisioner.createOwnModeSeatTokenProvisioner';

    assertNonEmptyString(registryPath, 'registryPath', caller);
    assertNonEmptyString(planeId, 'planeId', caller);

    return async ({agentIdentityNodeId} = {}) => {
        const timestamp = typeof now === 'function' ? now() : now;
        const minted    = await provisionOwnModeSeatToken({registryPath, planeId, agentIdentityNodeId, now: timestamp});

        return minted.token
    }
}
