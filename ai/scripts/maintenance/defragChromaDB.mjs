import {program}           from 'commander';
import {ChromaClient}      from 'chromadb';
import {execSync}          from 'child_process';
import crypto              from 'crypto';
import fs                  from 'fs-extra';
import path                from 'path';
import {fileURLToPath}     from 'url';
import {isDeepStrictEqual} from 'node:util';
import Neo                 from 'neo.mjs/src/Neo.mjs';
import AiConfig            from '../../config.mjs';
import {
    resolveHeavyMaintenanceLeasePath,
    withHeavyMaintenanceLease
} from '../../daemons/orchestrator/services/HeavyMaintenanceLeaseService.mjs';
import {chromaListCollectionNames, registerNeoChromaEmbeddingFunctions}                   from '../../services/shared/vector/chromaClientPrimitives.mjs';
import {auditChromaVectorCoverage}                                                        from './checkChromaIntegrity.mjs';
import {extractMemoryCoreCollectionData, truncateToEmbedTokenBudget}                      from './repairMemoryCoreStoredEmbeddings.mjs';
import {isTurnMemoryType, toChromaRecordSets}                                             from '../../services/memory-core/helpers/turnDocumentText.mjs';
import {resolveAutonomousRepairExit}                                                      from '../../services/memory-core/helpers/acceptedLossSettlement.mjs';
import {appendAutoAcceptedLoss, getAcceptedLossAuditFilePath, writeAutoAcceptedLossState} from '../../services/memory-core/helpers/acceptedLossAuditStore.mjs';
import {isEntryModule}                                                                    from '../../services/shared/isEntryModule.mjs';

/**
 * @summary Defragments collection groups inside the unified ChromaDB store.
 *
 * Knowledge Base and Memory Core share the same store. The target selects the collections to
 * rewrite. Memory Core requires explicit opt-in and a snapshot matching every pending source.
 *
 * ## Peer Architecture
 *
 * This CLI script and `ai/scripts/maintenance/backup.mjs` are **peer scripts with orthogonal responsibilities**
 * on the local CLI path:
 *
 * - `backup.mjs` captures current state as portable JSONL (including Knowledge Base embeddings) via the
 *   `ai/services.mjs` SDK boundary.
 * - The **local CLI path** (`node ai/scripts/maintenance/defragChromaDB.mjs --target knowledge-base`) retains
 *   its own private physical directory copy (`dist/chromadb-backups/<target>/`, step 1 below) for instant
 *   local HNSW index rollback without delegating to `backup.mjs`.
 * - The **autonomous `defrag` heal operation** (`ai/services/memory-core/helpers/defragHeal.mjs`) runs on
 *   profiles without mutable persist-directory access and snapshots via `backup.mjs`'s integrity-checked JSONL
 *   bundle (`bundle-meta.integrity`) before invoking {@link rewriteCollectionViaShadowPromotion} over the
 *   Chroma client; the physical directory copy stays exclusively on the local CLI path.
 *
 * Operators who want compacted backups on the local CLI compose at the shell layer:
 * `npm run ai:defrag-kb && npm run ai:backup`.
 *
 * ## The Shadow-Promote Strategy
 *
 * 1.  **Pre-Rewrite Snapshot (Local CLI Path Only)**: Before a local CLI rewrite, a full physical copy of the
 *     database folder is created via `fs.copy()`. This preserves exact HNSW index state for instant local
 *     restore if the shadow-promotion ETL fails mid-flight. Physical copies live at
 *     `dist/chromadb-backups/<target>/` (local CLI only; autonomous `defrag` heal snapshots via the JSONL
 *     bundle at `AiConfig.backupPath`). Automated retention: keep last 3, delete others older than 7 days.
 * 2.  **Extract (ETL)**: All data (IDs, embeddings, metadata, documents) is fetched from every collection in the
 *     selected collection group into an in-memory buffer.
 * 3.  **Shadow Load**: A process-unique shadow collection is created and loaded with the extracted data.
 * 4.  **Promote**: The live KB collection is renamed to parking, the shadow is renamed to the canonical name,
 *     then the parked old collection is deleted only after the canonical replacement validates.
 * 5.  **Cleanup (Physical)**: The filesystem is scanned for orphaned segment directories — UUID dirs absent
 *     from the live segment registry (`chroma.sqlite3` `segments` table) — which are physically deleted. The
 *     keep-set is the *segment* registry (on-disk dirs are segment-named), spanning the whole shared store,
 *     never a single target's collection ids.
 *
 * This is not an SQLite FTS5 integrity repair. If `pragma quick_check` reports malformed full-text search
 * indexes, use the dedicated integrity-repair lane instead of collection defrag.
 *
 * Usage:
 * `node ai/scripts/maintenance/defragChromaDB.mjs --target knowledge-base`
 * `node ai/scripts/maintenance/defragChromaDB.mjs --target memory-core` (refused without opt-in)
 *
 * @module ai.scripts.maintenance.defragChromaDB
 * @see ai/scripts/maintenance/backup.mjs   Canonical JSONL bundle backup orchestrator (peer, not dependency)
 * @see Neo.ai.mcp.server.knowledge-base.Config
 * @see Neo.ai.mcp.server.memory-core.Config
 * @see https://github.com/neomjs/neo/issues/10129
 */

const __filename   = fileURLToPath(import.meta.url);
const __dirname    = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');
export const LOCAL_AI_CONFIG_FILE = path.join(PROJECT_ROOT, 'ai', 'config.mjs');
const DEFRAG_STATE_DIR = path.join(PROJECT_ROOT, '.neo-ai-data', 'maintenance', 'defrag-state');
const MEMORY_CORE_UNSAFE_MESSAGE  =
    'Memory Core defrag is disabled until a safe multi-collection shadow/parking promotion exists. ' +
    'MC is an irreplaceable store; use backup/restore or a purpose-built repair lane instead of delete/recreate defrag.';
const ACCEPTED_LOSS_STATE_SCHEMA_VERSION = 1;
const FETCH_INCLUDE                      = ['embeddings', 'metadatas', 'documents'];
// A cosine-store round trip can change the last bits. Use four float32 epsilons relative
// to each original coordinate, with no absolute allowance that could erase a small value.
const VECTOR_RELATIVE_TOLERANCE = 4 * 2 ** -23;
const formatMb                  = bytes => (bytes / 1024 / 1024).toFixed(2);

registerNeoChromaEmbeddingFunctions({
    dummyEmbeddingFunction: AiConfig.dummyEmbeddingFunction
});

/**
 * @summary Adapts a target config's shared Chroma coordinates and target-specific fields.
 * @param {Object} cfg Target config singleton.
 * @param {Object} extra Target-specific adapted fields.
 * @returns {Object}
 */
function adaptChromaTarget(cfg, extra) {
    return {
        host: cfg.engines.chroma.host,
        path: cfg.engines.chroma.dataDir,
        port: cfg.engines.chroma.port,
        ...extra
    }
}

/**
 * @summary Creates an Error carrying a stable machine-readable `code` and optional metadata.
 * @param {String} message Error message.
 * @param {String} code Machine-readable error code.
 * @param {Object} [extra] Additional error properties.
 * @returns {Error}
 */
function createCodedError(message, code, extra) {
    return Object.assign(new Error(message), {code, ...extra})
}

// Configuration Mapping
// Maps CLI target names to their collection-group config files. Both targets resolve
// to the same unified Chroma persist dir; only the collection set differs.
export const TARGETS = {
    'knowledge-base': {
        configPath: '../../mcp/server/knowledge-base/config.mjs',
        adapt     : cfg => adaptChromaTarget(cfg, {collections: [cfg.collectionName]})
    },
    'memory-core'   : {
        configPath: '../../mcp/server/memory-core/config.mjs',
        adapt     : cfg => adaptChromaTarget(cfg, {
            embeddingProvider: cfg.embeddingProvider,
            collections      : [
                cfg.collections.memory,
                cfg.collections.session,
                cfg.collections.graph
            ].filter(Boolean)
        })
    }
};

/**
 * Dynamically loads and adapts the configuration for the specified target.
 *
 * @param {String} targetName - The name of the target (e.g., 'knowledge-base').
 * @returns {Promise<Object>} The adapted configuration object {host, path, port, collections}.
 * @throws {Error} If the target is unknown or the config cannot be loaded.
 */
async function loadConfig(targetName) {
    const targetDef = TARGETS[targetName];
    if (!targetDef) {
        throw new Error(`Unknown target: ${targetName}. Valid targets: ${Object.keys(TARGETS).join(', ')}`);
    }

    const configAbsPath = path.resolve(__dirname, targetDef.configPath);
    console.log(`📖 Loading config from: ${configAbsPath}`);

    try {
        const module = await import(configAbsPath);
        return targetDef.adapt(module.default);
    } catch (e) {
        throw new Error(`Failed to load config for ${targetName}: ${e.message}`);
    }
}

/**
 * Loads the gitignored Tier-1 AI config for operator-run scripts when present.
 * @param {Object} [options]
 * @param {String} [options.configPath=LOCAL_AI_CONFIG_FILE] Config path.
 * @param {Object} [options.aiConfig=AiConfig] Config singleton.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<Object>}
 */
export async function loadTopLevelAiConfig({
    configPath = LOCAL_AI_CONFIG_FILE,
    aiConfig   = AiConfig,
    fsModule   = fs
} = {}) {
    if (!await fsModule.pathExists(configPath)) {
        return {loaded: false, configPath};
    }

    await aiConfig.load(configPath);

    return {loaded: true, configPath};
}

/**
 * Resolves defrag snapshot retention from Tier-1 AI maintenance config.
 * @param {Object} [options]
 * @param {Object} [options.aiConfig=AiConfig] Tier-1 AI config.
 * @returns {Object}
 */
export function resolveDefragSnapshotRetention({
    aiConfig = AiConfig
} = {}) {
    return aiConfig.maintenance.defrag.snapshotRetention;
}

/**
 * Fails closed for target groups whose interruption safety is not yet proven. Memory Core is allowed
 * ONLY behind the explicit `allowMemoryCore` opt-in (the `--allow-memory-core` CLI flag), which routes
 * it through the dedicated full-enumeration repair path — never the KB delete/recreate defrag.
 *
 * @param {Object} options
 * @param {String} options.targetName CLI target name.
 * @param {Boolean} [options.allowMemoryCore=false] Explicit opt-in to the Memory Core repair path.
 * @returns {void}
 */
export function assertDefragTargetSupported({targetName, allowMemoryCore = false} = {}) {
    if (targetName === 'memory-core' && !allowMemoryCore) {
        throw createCodedError(MEMORY_CORE_UNSAFE_MESSAGE, 'DEFRAG_MEMORY_CORE_UNSAFE')
    }
}

/**
 * Creates a Chroma collection name that the KB ChromaManager recognizes as an
 * active swap artifact for `shadow` / `parking` phases.
 *
 * @param {String} collectionName Canonical collection name.
 * @param {String} phase Swap phase suffix.
 * @param {Object} [options]
 * @param {Number} [options.timestamp=Date.now()] Stable run timestamp.
 * @param {String} [options.uuid=crypto.randomUUID()] Unique suffix.
 * @returns {String}
 */
export function createSwapCollectionName(collectionName, phase, {
    timestamp = Date.now(),
    uuid      = crypto.randomUUID()
} = {}) {
    return `${collectionName}-${phase}-${timestamp}-${uuid}`
}

/**
 * Resolves the durable state marker for an in-flight defrag promotion.
 *
 * @param {Object} options
 * @param {String} options.targetName CLI target name.
 * @param {String} [options.projectRoot=PROJECT_ROOT] Repository root.
 * @returns {String}
 */
export function resolveDefragStatePath({
    targetName,
    projectRoot = PROJECT_ROOT
} = {}) {
    const stateDir = projectRoot === PROJECT_ROOT
        ? DEFRAG_STATE_DIR
        : path.join(projectRoot, '.neo-ai-data', 'maintenance', 'defrag-state');

    return path.join(stateDir, `${targetName}.json`)
}

/**
 * Refuses to run over an incomplete previous promotion unless its phase is explicitly resumable.
 *
 * @param {Object} options
 * @param {String} options.statePath State marker path.
 * @param {String[]} [options.allowedPhases=[]] Incomplete phases the caller knows how to resume.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<Object|undefined>} Existing resumable state, when allowed.
 */
export async function assertNoIncompleteDefragState({statePath, allowedPhases = [], fsModule = fs} = {}) {
    if (!await fsModule.pathExists(statePath)) return;

    const state = await fsModule.readJson(statePath);

    if (allowedPhases.includes(state.phase)) return state;

    throw createCodedError(
        `Incomplete Chroma defrag state found at ${statePath}. ` +
        `Phase '${state.phase}' for target '${state.targetName || 'unknown'}' must be recovered or cleared before rerun.`,
        'DEFRAG_INCOMPLETE_STATE',
        {state}
    )
}

/**
 * Writes the durable defrag phase marker.
 *
 * @param {Object} options
 * @param {String} options.statePath State marker path.
 * @param {Object} options.state Serializable state payload.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<void>}
 */
export async function writeDefragState({statePath, state, fsModule = fs} = {}) {
    await fsModule.ensureDir(path.dirname(statePath));
    await fsModule.writeJson(statePath, {
        ...state,
        updatedAt: new Date().toISOString()
    }, {spaces: 2})
}

/**
 * Clears the durable defrag phase marker after canonical validation succeeds.
 *
 * @param {Object} options
 * @param {String} options.statePath State marker path.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<void>}
 */
export async function clearDefragState({statePath, fsModule = fs} = {}) {
    await fsModule.remove(statePath)
}

/**
 * @summary Deletes the shadow of an attempt that stopped before its rename, then clears the marker that named it.
 *
 * Only the marker tells this shadow from one the Knowledge Base sync keeps to resume: both have the same name
 * pattern. A crash during the rename leaves the same phase, so without a canonical collection everything stays.
 *
 * @param {Object} options
 * @param {Object} options.client Chroma client.
 * @param {String} options.statePath State marker path.
 * @param {Object} [options.fsModule=fs] Filesystem seam.
 * @returns {Promise<void>}
 */
export async function discardAbortedShadow({client, statePath, fsModule = fs} = {}) {
    // A missing or unreadable marker names nothing.
    const state   = await fsModule.readJson(statePath).catch(() => null),
          aborted = ['creating-shadow', 'shadow-loading', 'shadow-loaded', 'live-rollback-complete'].includes(state?.phase),
          names   = aborted ? await chromaListCollectionNames({client}) : [];

    if (names.includes(state?.collectionName)) {
        if (names.includes(state.shadowName)) {
            await client.deleteCollection({name: state.shadowName})
        }

        await clearDefragState({statePath, fsModule})
    }
}

/**
 * Manages backup retention.
 * Policy: Keep the newest `keepMinimum` snapshots, delete older extras after `maxDays`.
 *
 * @param {String} backupDir - The directory containing backups.
 * @param {Object} [retention] Retention policy.
 * @param {Number} [retention.keepMinimum=3] Newest snapshots retained unconditionally.
 * @param {Number} [retention.maxDays=7] Extra snapshots older than this are removed.
 */
export async function cleanOldBackups(backupDir, retention = resolveDefragSnapshotRetention()) {
    try {
        if (!await fs.pathExists(backupDir)) return;

        const keepMinimum = Number.isInteger(retention?.keepMinimum) ? retention.keepMinimum : 3,
              maxDays     = Number.isFinite(retention?.maxDays)      ? retention.maxDays     : 7,
              cutoff      = Date.now() - (maxDays * 24 * 60 * 60 * 1000),
              backups     = (await fs.readdir(backupDir, {withFileTypes: true}))
                  .filter(e => e.isDirectory() && e.name.startsWith('backup-'))
                  // timestamp is the last part; filter out any filenames that didn't match the parsing logic
                  .map(e => ({name: e.name, path: path.join(backupDir, e.name), time: parseInt(e.name.split('-').at(-1))}))
                  .filter(b => !isNaN(b.time))
                  .sort((a, b) => b.time - a.time); // Newest first

        for (const backup of backups.slice(keepMinimum)) {
            if (backup.time < cutoff) {
                console.log(`   🗑️  Removing old backup: ${backup.name}`);
                await fs.remove(backup.path);
            }
        }
    } catch (e) {
        console.warn(`   ⚠️  Backup cleanup failed (non-critical): ${e.message}`);
    }
}

/**
 * Recursively calculates the size of a directory in bytes.
 *
 * @param {String} dir - The directory path.
 * @returns {Promise<Number>} The total size in bytes.
 */
async function getDirSize(dir) {
    let size = 0;

    for (const file of await fs.readdir(dir, {withFileTypes: true})) {
        const filePath = path.join(dir, file.name);
        size += file.isDirectory() ? await getDirSize(filePath) : (await fs.stat(filePath)).size;
    }

    return size;
}

/**
 * Runs the SQLite VACUUM command on the chroma.sqlite3 file.
 * This is critical for reclaiming disk space after mass deletions.
 *
 * @param {String} dbDir - The directory containing chroma.sqlite3.
 */
function vacuumSqlite(dbDir) {
    const sqlitePath = path.join(dbDir, 'chroma.sqlite3');
    if (fs.existsSync(sqlitePath)) {
        console.log(`   🧹 Running SQLite VACUUM on ${sqlitePath}...`);
        try {
            execSync(`sqlite3 "${sqlitePath}" "VACUUM;"`, {stdio: 'inherit'});
            console.log(`   ✅ VACUUM complete.`);
        } catch (e) {
            console.warn(`   ⚠️  VACUUM failed (sqlite3 CLI might be missing?): ${e.message}`);
        }
    } else {
        console.log(`   ℹ️  No chroma.sqlite3 found to vacuum.`);
    }
}

/**
 * Resolves the set of live Chroma segment ids registered in a persist dir's
 * `chroma.sqlite3`. On-disk UUID directories are named by *segment* id (VECTOR /
 * METADATA), which is a disjoint UUID space from *collection* id — so the segment
 * registry, not recreated collection ids, is the authoritative keep-set for physical
 * orphan cleanup. In the unified topology a single persist dir is shared across all
 * subsystems, so the keep-set must span the whole instance, never one target.
 *
 * @param {Object} options
 * @param {String} options.dbPath Persist dir containing `chroma.sqlite3`.
 * @param {Function} [options.execFn=execSync] `child_process.execSync` seam (testing).
 * @returns {Set<String>} Live segment ids; empty when no sqlite is present.
 */
export function resolveLiveSegmentIds({dbPath, execFn = execSync} = {}) {
    const sqlitePath = path.join(dbPath, 'chroma.sqlite3');

    if (!fs.existsSync(sqlitePath)) {
        return new Set();
    }

    const raw = execFn(`sqlite3 "${sqlitePath}" "SELECT id FROM segments;"`, {
        encoding : 'utf8',
        maxBuffer: 64 * 1024 * 1024
    });

    return new Set(raw.split('\n').map(line => line.trim()).filter(Boolean));
}

/**
 * Removes orphaned segment directories: on-disk UUID dirs whose name is not a live
 * segment id. Preserves every live segment dir (across all collections) and any
 * non-UUID entry. This is the unified-store-safe keep-set; the prior collection-id
 * keep-set matched zero segment dirs and deleted live HNSW indices on next restart.
 *
 * @param {Object} options
 * @param {String} options.dbPath Persist dir to scan.
 * @param {Set<String>} options.liveSegmentIds Authoritative keep-set of live segment ids.
 * @param {Object} [options.fsModule=fs] `fs-extra` seam (testing).
 * @param {Function} [options.log=console.log] Log seam (testing).
 * @returns {Promise<{kept: String[], removed: String[]}>}
 */
export async function cleanOrphanedSegmentDirs({dbPath, liveSegmentIds, fsModule = fs, log = console.log}) {
    const kept    = [];
    const removed = [];
    const entries = await fsModule.readdir(dbPath, {withFileTypes: true});

    for (const entry of entries) {
        // UUIDv4 heuristic (36 chars, contains hyphen) guards non-segment system entries.
        if (!entry.isDirectory() || entry.name.length !== 36 || !entry.name.includes('-')) {
            continue;
        }

        if (liveSegmentIds.has(entry.name)) {
            kept.push(entry.name);
            log(`   ✨ Keeping live segment: ${entry.name}`);
        } else {
            removed.push(entry.name);
            log(`   🗑️  Deleting orphan: ${entry.name}`);
            await fsModule.remove(path.join(dbPath, entry.name));
        }
    }

    return {kept, removed};
}

/**
 * Normalizes Chroma document payloads for collection re-insertion.
 *
 * @param {Array} documents Chroma document values.
 * @returns {String[]}
 */
export function sanitizeDocuments(documents = []) {
    return documents.map(d => {
        if (d == null)             return '';
        if (typeof d === 'object') return JSON.stringify(d);
        return String(d)
    })
}

/**
 * @summary Preserves a documentless turn while normalizing other missing documents for Chroma.
 * @param {*} document Stored document.
 * @param {Object|null} metadata Stored metadata.
 * @returns {String|null}
 */
function copyDocument(document, metadata) {
    return document == null && isTurnMemoryType(metadata?.type) ? null : sanitizeDocuments([document])[0]
}

/**
 * Adds extracted collection data into a replacement collection in batches.
 *
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {Object} options.data Extracted `{ids, embeddings, metadatas, documents}`.
 * @param {Number} [options.batchSize=1000] Chroma add batch size.
 * @param {Function} [options.writeProgress=process.stdout.write.bind(process.stdout)] Progress sink.
 * @param {Function} [options.log=console.log] Log sink.
 * @returns {Promise<void>}
 */
export async function addCollectionData({
    collection,
    data,
    batchSize     = 1000,
    writeProgress = process.stdout.write.bind(process.stdout),
    log           = console.log
} = {}) {
    const total = data.ids.length;

    for (let i = 0; i < total; i += batchSize) {
        const end  = Math.min(i + batchSize, total),
              rows = data.ids.slice(i, end).map((id, offset) => ({
                  id,
                  embedding: data.embeddings[i + offset],
                  metadata : data.metadatas[i + offset],
                  document : copyDocument(data.documents[i + offset], data.metadatas[i + offset])
              }));

        writeProgress(`     Upserting ${i} to ${end}... `);

        for (const recordSet of toChromaRecordSets(rows)) {
            await collection.add(recordSet);
        }
        log('✅');
    }
}

/**
 * @summary Validates that a rewritten collection is readable before promotion / completion.
 *
 * Validates `Array.isArray(data?.ids)` before delegating to {@link validateLoadedCollectionByIds}.
 *
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {Object} options.data Extracted source data.
 * @param {String} options.collectionName Collection name for diagnostics.
 * @returns {Promise<{count: Number}>}
 */
export async function validateLoadedCollection({collection, data, collectionName} = {}) {
    if (!Array.isArray(data?.ids)) {
        throw new TypeError(`Collection '${collectionName}' validation failed: expected an Array 'data.ids'.`)
    }

    return validateLoadedCollectionByIds({collection, ids: data.ids, collectionName})
}

/**
 * @summary Lists all ids in a collection without requesting embeddings, failing closed on non-array `ids` pages.
 *
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {Number} [options.batchSize=2000] Chroma get page size.
 * @returns {Promise<String[]>}
 */
export async function listCollectionIds({collection, batchSize = 2000} = {}) {
    const ids    = [];
    let   offset = 0;

    while (true) {
        const batch = await collection.get({limit: batchSize, offset, include: []});

        if (!Array.isArray(batch?.ids)) {
            throw new TypeError(`listCollectionIds: collection.get(offset=${offset}) returned non-array ids.`)
        }

        if (batch.ids.length === 0) {
            break;
        }

        ids.push(...batch.ids);
        offset += batchSize;

        if (batch.ids.length < batchSize) {
            break;
        }
    }

    return ids
}

/**
 * Validates a loaded replacement collection without holding full source vectors in memory.
 *
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {String[]} options.ids Expected source ids.
 * @param {String} options.collectionName Collection name for diagnostics.
 * @returns {Promise<{count: Number}>}
 */
export async function validateLoadedCollectionByIds({collection, ids = [], collectionName} = {}) {
    const expected = ids.length;
    const count    = await collection.count();

    if (count !== expected) {
        throw new Error(`Collection '${collectionName}' validation failed: expected ${expected} rows, found ${count}.`)
    }

    if (expected > 0) {
        const sampleId = ids[0];
        const sample   = await collection.get({ids: [sampleId], include: []});

        if (!sample.ids?.includes(sampleId)) {
            throw new Error(`Collection '${collectionName}' validation failed: sample id '${sampleId}' was not readable.`)
        }
    }

    return {count}
}

/**
 * @summary Builds the parking name and shared durable state payload for shadow promotion.
 * @param {Object} options
 * @param {String} options.collectionName Canonical collection name.
 * @param {String} options.shadowName Loaded shadow collection name.
 * @param {Number} options.sourceCount Expected row count.
 * @param {Object} [options.stateBase={}] Stable fields written into every phase marker.
 * @param {Number} [options.timestamp=Date.now()] Stable run timestamp.
 * @param {Function} [options.uuidFactory=crypto.randomUUID] Unique id factory.
 * @returns {{parkingName: String, baseState: Object}}
 */
function createSwapBaseState({
    collectionName,
    shadowName,
    sourceCount,
    stateBase   = {},
    timestamp   = Date.now(),
    uuidFactory = crypto.randomUUID
}) {
    const parkingName = createSwapCollectionName(collectionName, 'parking', {timestamp, uuid: uuidFactory()});

    return {
        parkingName,
        baseState: {...stateBase, collectionName, sourceCount, shadowName, parkingName}
    }
}

/**
 * @summary Validates a loaded shadow collection and swaps it into the canonical name with bounded rollback.
 *
 * Validates `shadowCollection` against `sourceIds`, records `loadedPhase`, performs the `live -> parking` /
 * `shadow -> canonical` rename pair, validates the canonical replacement, and deletes or retains the parked
 * source according to `deleteParking`. On failure after parking but before promotion, rolls back the live
 * collection (`live-rollback-complete`). Callers that created a fresh shadow supply `onUnparkedFailure` so an
 * abort with the live collection unparked or rolled back discards the shadow via {@link discardAbortedShadow};
 * resumable callers omit it to preserve the loaded shadow.
 *
 * @param {Object} options
 * @param {Object} options.client Chroma client.
 * @param {String} options.collectionName Canonical collection name.
 * @param {Object} options.shadowCollection Loaded shadow collection handle.
 * @param {String} options.shadowName Loaded shadow collection name.
 * @param {String} options.parkingName Pre-generated parking collection name.
 * @param {String[]} options.sourceIds Expected source ids.
 * @param {Object} options.embeddingFunction Chroma embedding function.
 * @param {String} options.statePath Durable state marker path.
 * @param {Object} options.baseState Stable fields written into every phase marker.
 * @param {String} options.loadedPhase Durable phase recorded after shadow validation succeeds.
 * @param {Boolean} [options.deleteParking=true] Delete parked source after canonical validation when true; retain with `parking-retained` marker when false.
 * @param {Function|null} [options.onUnparkedFailure=null] Optional cleanup hook invoked when failure leaves the live collection unparked or rolled back.
 * @param {Function} [options.writeStateFn=writeDefragState] State writer seam.
 * @param {Function} [options.warn=console.warn] Warning sink.
 * @returns {Promise<Object>}
 */
async function validateAndSwapShadow({
    client,
    collectionName,
    shadowCollection,
    shadowName,
    parkingName,
    sourceIds,
    embeddingFunction,
    statePath,
    baseState,
    loadedPhase,
    deleteParking     = true,
    onUnparkedFailure = null,
    writeStateFn      = writeDefragState,
    warn              = console.warn
} = {}) {
    const markPhase = phase => writeStateFn({statePath, state: {...baseState, phase}});

    let liveCollection,
        liveParked     = false,
        shadowPromoted = false,
        parkingDeleted = false;

    try {
        await validateLoadedCollectionByIds({collection: shadowCollection, ids: sourceIds, collectionName: shadowName});
        await markPhase(loadedPhase);

        liveCollection = await client.getCollection({name: collectionName, embeddingFunction});

        await liveCollection.modify({name: parkingName});
        liveParked = true;
        await markPhase('live-parked');

        await shadowCollection.modify({name: collectionName});
        shadowPromoted = true;
        await markPhase('shadow-promoted');

        const canonicalCollection = await client.getCollection({name: collectionName, embeddingFunction});
        await validateLoadedCollectionByIds({collection: canonicalCollection, ids: sourceIds, collectionName});
        await markPhase('canonical-validated');

        if (deleteParking) {
            try {
                await client.deleteCollection({name: parkingName});
                parkingDeleted = true;
                await markPhase('parking-deleted');
            } catch (error) {
                warn(`   ⚠️  Could not delete parked pre-defrag collection '${parkingName}': ${error.message}`);
            }
        } else {
            await markPhase('parking-retained');
        }

        return {collectionName, shadowName, parkingName, sourceCount: sourceIds.length, parkingDeleted}
    } catch (error) {
        if (liveParked && !shadowPromoted && liveCollection) {
            try {
                await liveCollection.modify({name: collectionName});
                liveParked = false;
                await markPhase('live-rollback-complete');
            } catch (rollbackError) {
                warn(`   ⚠️  Failed to roll back parked collection '${parkingName}': ${rollbackError.message}`);
            }
        }

        if (!liveParked && onUnparkedFailure) {
            await onUnparkedFailure();
        }

        throw error
    }
}

/**
 * @summary Rewrites one canonical collection through a shadow/parking promotion.
 *
 * The canonical name remains live while the shadow loads; the only absent-canonical
 * window is the bounded live->parking / shadow->canonical rename pair, where
 * active `shadow` / `parking` names make KB healthcheck fail closed instead of
 * creating an empty canonical collection.
 *
 * A failure before the rename deletes the shadow and the marker. If Chroma refuses the delete, the marker
 * stays for {@link discardAbortedShadow}.
 *
 * @param {Object} options
 * @param {Object} options.client Chroma client.
 * @param {String} options.collectionName Canonical collection name.
 * @param {Object} [options.data] Extracted in-memory source data (`{ids, embeddings, metadatas, documents}`).
 * @param {String[]} [options.sourceIds] Expected source ids when streaming via `loadShadowFn` instead of `data`.
 * @param {Function} [options.loadShadowFn] Streaming loader `async ({collection, shadowName}) => void` used when `data` is omitted.
 * @param {Object} options.embeddingFunction Chroma embedding function.
 * @param {String} options.statePath Durable state marker path.
 * @param {Object} [options.stateBase] Stable fields written into every phase marker.
 * @param {Number} [options.timestamp=Date.now()] Stable run timestamp.
 * @param {Function} [options.uuidFactory=crypto.randomUUID] Unique id factory.
 * @param {Function} [options.log=console.log] Log sink.
 * @param {Function} [options.warn=console.warn] Warning sink.
 * @param {Function} [options.writeProgress] Progress sink.
 * @returns {Promise<Object>}
 */
export async function rewriteCollectionViaShadowPromotion({
    client, collectionName, data, sourceIds, loadShadowFn, embeddingFunction,
    statePath, stateBase = {}, timestamp = Date.now(), uuidFactory = crypto.randomUUID,
    log = console.log, warn = console.warn, writeProgress
} = {}) {
    const usesStreamLoader = typeof loadShadowFn === 'function';

    if (!usesStreamLoader && !Array.isArray(data?.ids)) {
        throw new TypeError("rewriteCollectionViaShadowPromotion requires either 'data' or '{loadShadowFn, sourceIds}'.");
    }
    if (usesStreamLoader && !Array.isArray(sourceIds)) {
        throw new TypeError("rewriteCollectionViaShadowPromotion requires an Array 'sourceIds' when 'loadShadowFn' is used.");
    }

    const expectedIds              = usesStreamLoader ? sourceIds : data.ids,
          shadowName               = createSwapCollectionName(collectionName, 'shadow', {timestamp, uuid: uuidFactory()}),
          {parkingName, baseState} = createSwapBaseState({
              collectionName, shadowName, sourceCount: expectedIds.length, stateBase, timestamp, uuidFactory
          }),
          markPhase                = phase => writeDefragState({statePath, state: {...baseState, phase}}),
          discardShadow            = async () => {
              // While the canonical collection has its name, the shadow is only an unfinished copy of it. Once it lost
              // the name, everything stays: the marker is the only record of where the original is parked. The discard
              // asks Chroma for the name, because a rename can land although its response is lost.
              try {
                  await discardAbortedShadow({client, statePath});
              } catch (shadowError) {
                  warn(`   ⚠️  Could not delete shadow collection '${shadowName}': ${shadowError.message}`);
              }
          };

    await markPhase('creating-shadow');

    const shadowCollection = await client.createCollection({
        name    : shadowName,
        embeddingFunction,
        metadata: {"hnsw:space": "cosine"}
    });

    try {
        await markPhase('shadow-loading');
        if (usesStreamLoader) {
            await loadShadowFn({collection: shadowCollection, shadowName});
        } else {
            await addCollectionData({collection: shadowCollection, data, writeProgress, log});
        }
    } catch (error) {
        await discardShadow();
        throw error
    }

    return validateAndSwapShadow({
        client, collectionName, shadowCollection, shadowName, parkingName,
        sourceIds        : expectedIds,
        embeddingFunction,
        statePath,
        baseState,
        loadedPhase      : 'shadow-loaded',
        deleteParking    : true,
        onUnparkedFailure: discardShadow,
        warn
    })
}

/**
 * @summary Promotes an already loaded shadow collection to the canonical name.
 *
 * Memory Core repair uses this after streaming recovered batches durably into a resumable
 * shadow collection. The shadow-loading phase is restartable; the bounded rename phase is
 * deliberately not auto-resumed because the live canonical name may have been parked.
 *
 * Retained-parking lifecycle: when `deleteParking` is false (the partial-promotion path, where
 * recovered rows are promoted but unrecoverable rows remain), the pre-promotion source is renamed to
 * a timestamped, uuid-suffixed parking collection (`<collectionName>-parking-<timestamp>-<uuid>`) and
 * KEPT as a recovery asset instead of being deleted; a `parking-retained` state marker records its
 * `parkingName` so an operator can inspect the unrecoverable residue and delete it after recovery.
 * Because each partial run mints a fresh parking name, repeated partial repairs accumulate distinct
 * parking collections — they are bounded by operator cleanup, not auto-pruned. A defrag or cleanup
 * pass must therefore treat a `parking-retained` source as live recovery state, never as orphaned clutter.
 *
 * @param {Object} options
 * @param {Object} options.client Chroma client.
 * @param {String} options.collectionName Canonical collection name.
 * @param {Object} options.shadowCollection Loaded shadow collection handle.
 * @param {String} options.shadowName Loaded shadow collection name.
 * @param {String[]} options.sourceIds Expected source ids.
 * @param {Object} options.embeddingFunction Chroma embedding function.
 * @param {String} options.statePath Durable state marker path.
 * @param {Object} [options.stateBase] Stable fields written into every phase marker.
 * @param {Boolean} [options.deleteParking=true] When true, delete the parked source after the promoted collection validates; when false (partial promotion), retain it as a recovery asset and write a `parking-retained` state marker.
 * @param {Number} [options.timestamp=Date.now()] Stable run timestamp.
 * @param {Function} [options.uuidFactory=crypto.randomUUID] Unique id factory.
 * @param {Function} [options.writeStateFn=writeDefragState] State writer seam.
 * @param {Function} [options.warn=console.warn] Warning sink.
 * @returns {Promise<Object>}
 */
export async function promoteLoadedShadowCollection({
    client, collectionName, shadowCollection, shadowName, sourceIds, embeddingFunction,
    statePath, stateBase = {}, deleteParking = true, timestamp = Date.now(),
    uuidFactory = crypto.randomUUID, writeStateFn = writeDefragState, warn = console.warn
} = {}) {
    const {parkingName, baseState} = createSwapBaseState({
        collectionName, shadowName, sourceCount: sourceIds.length, stateBase, timestamp, uuidFactory
    });

    return validateAndSwapShadow({
        client, collectionName, shadowCollection, shadowName, parkingName, sourceIds,
        embeddingFunction, statePath, baseState,
        loadedPhase: 'memory-core-repair-shadow-loaded',
        deleteParking, writeStateFn, warn
    })
}

/**
 * @summary Rejects a snapshot that names a different collection or omits live records.
 * Even a matching collection id can describe an older copy. Compare metadata ids without
 * fetching embeddings, since a missing vector can be the reason for the repair.
 *
 * @param {Object} options
 * @param {String} options.collectionName Collection name being repaired.
 * @param {Object[]} options.coverageRows Audit rows with this name.
 * @param {Object} options.collection Live Chroma collection.
 * @returns {Promise<Object>} The unique matching audit row.
 */
async function verifyMemoryCoreRepairSource({collectionName, coverageRows, collection}) {
    const {id} = collection;

    if (typeof id !== 'string' || !id.trim()) {
        throw new Error(`Cannot repair '${collectionName}': live collection id is unavailable.`);
    }

    const matches = coverageRows.filter(row => row.collectionId === id);

    if (matches.length !== 1) {
        const reason = matches.length ? 'multiple coverage rows match' : 'none match';
        throw new Error(`Cannot repair '${collectionName}': ${reason} live collection id '${id}'.`);
    }

    const {allIds}  = matches[0],
          liveIds   = await listCollectionIds({collection}),
          remaining = new Set(Array.isArray(allIds) ? allIds : []);

    if (!Array.isArray(allIds) || remaining.size !== allIds.length ||
        liveIds.length !== allIds.length || liveIds.some(key => !remaining.delete(key))) {
        throw new Error(`Cannot repair '${collectionName}': snapshot and live metadata ids disagree.`);
    }

    return matches[0]
}

/**
 * @summary Partitions per-collection repair results into name buckets by outcome class.
 * @param {Object[]} results Per-collection repair results.
 * @returns {{aborted: String[], partialPromoted: String[], promoted: String[], nonClean: String[]}}
 */
function partitionRepairResultNames(results) {
    const names           = pred => results.filter(pred).map(result => result.collectionName),
          aborted         = names(result => result.aborted),
          partialPromoted = names(result => result.partialPromoted);

    return {
        aborted,
        partialPromoted,
        promoted: names(result => result.promotion),
        nonClean: [...aborted, ...partialPromoted]
    }
}

/**
 * @summary Builds the durable state fields shared across non-clean Memory Core repair markers.
 * @param {Object} options
 * @param {String} options.phase Repair marker phase.
 * @param {Array} [options.unrecoverable] Unrecoverable rows for the active collection.
 * @param {Boolean} [options.normalizePreview=true] True formats via `createUnrecoverablePreview`; false keeps raw `slice(0, 20)`.
 * @param {Boolean} [options.includeUnrecoverable=false] True includes the full `unrecoverable` array.
 * @param {Object} [options.extra] Additional phase-specific fields.
 * @returns {Object}
 */
function buildNonCleanRepairState({
    phase,
    unrecoverable,
    normalizePreview     = true,
    includeUnrecoverable = false,
    ...extra
}) {
    return {
        ...extra,
        phase,
        unrecoverableCount  : unrecoverable?.length,
        unrecoverablePreview: normalizePreview
            ? createUnrecoverablePreview(unrecoverable)
            : (unrecoverable || []).slice(0, 20),
        ...(includeUnrecoverable ? {unrecoverable: unrecoverable || []} : {})
    }
}

/**
 * @summary Reads one bounded batch by ID, requiring a complete response even if Chroma reorders rows.
 * @param {Object} collection Chroma collection.
 * @param {String[]} ids Distinct requested IDs.
 * @param {Boolean} vectors Whether the stored vectors must be readable.
 * @returns {Promise<Map>} Stored fields by ID.
 */
async function readRepairBatch(collection, ids, vectors) {
    const include = vectors ? FETCH_INCLUDE : ['documents', 'metadatas'],
          data    = await collection.get({ids, include}),
          pending = new Set(ids),
          rows    = new Map();

    if (['ids', ...include].some(key => !Array.isArray(data?.[key]) || data[key].length !== ids.length)) {
        throw new Error('Incomplete shadow repair read.');
    }

    for (const [i, id] of data.ids.entries()) {
        const document = data.documents[i],
              metadata = data.metadatas[i],
              vector   = vectors ? data.embeddings[i] : null;

        if (!pending.delete(id) || document === undefined || metadata === undefined ||
            (vectors && (!Array.isArray(vector) || !vector.length || vector.includes(undefined) || !vector.every(Number.isFinite)))) {
            throw new Error('Invalid shadow repair row.');
        }
        rows.set(id, {document, metadata, vector});
    }

    return rows
}

/**
 * @summary Verifies saved work before it can exempt a row from extraction. A missing source
 * vector cannot be exported, but its original document and metadata must still match.
 * @param {Object} source Canonical collection and its audited ID lists.
 * @param {Object} shadow Staged collection to reuse.
 * @param {Function} listIdsFn ID-only reader.
 * @returns {Promise<String[]>} Verified IDs to skip.
 */
async function verifiedShadowIds({collection, allIds, missingVectorIds}, shadow, listIdsFn = listCollectionIds) {
    const saved   = await listIdsFn({collection: shadow}),
          source  = new Set(allIds),
          missing = new Set(missingVectorIds);

    if (!shadow.id || collection.id === shadow.id || saved.some(id => !source.delete(id)) || saved.length !== await shadow.count()) {
        throw new Error('Inconsistent shadow IDs. Refusing ambiguous resume.');
    }

    for (const missingVector of [false, true]) {
        const group = saved.filter(id => missing.has(id) === missingVector);

        for (let i = 0; i < group.length; i += 128) {
            const ids     = group.slice(i, i + 128),
                  current = await readRepairBatch(collection, ids, !missingVector),
                  staged  = await readRepairBatch(shadow, ids, true);

            for (const [id, {document, metadata, vector}] of current) {
                const row           = staged.get(id),
                      changedVector = vector && (vector.length !== row.vector.length ||
                          vector.some((v, j) => Math.abs(v - row.vector[j]) > VECTOR_RELATIVE_TOLERANCE * Math.abs(v)));

                if (changedVector || row.document !== copyDocument(document, metadata) || !isDeepStrictEqual(row.metadata, metadata)) {
                    throw new Error('Saved shadow differs from its source. Refusing stale repair data.');
                }
            }
        }
    }

    return saved
}

/**
 * @summary Repairs one Memory Core collection through a resumable shadow-load phase.
 *
 * Recovered batches are added to the shadow collection immediately, then the state marker records
 * the loaded count. If the process crashes, the next run verifies saved rows against the source
 * before skipping them during extraction and re-embedding.
 *
 * @param {Object} options
 * @param {Object} options.client Chroma client.
 * @param {String} options.collectionName Canonical collection name.
 * @param {Object} options.collection Live canonical collection handle.
 * @param {String[]} options.allIds Full source ids from metadata enumeration.
 * @param {String[]} options.missingVectorIds Ids missing from the vector index.
 * @param {Function} options.embedFn Re-embedder.
 * @param {Object} options.embeddingFunction Chroma embedding function.
 * @param {String} options.statePath Durable defrag state path.
 * @param {Object} [options.stateBase={}] Stable state fields.
 * @param {Object|null} [options.resumeState=null] Previously allowed resumable state.
 * @param {Function} [options.extractFn=extractMemoryCoreCollectionData] Extraction seam.
 * @param {Function} [options.addDataFn=addCollectionData] Shadow add seam.
 * @param {Function} [options.listIdsFn=listCollectionIds] Collection id listing seam.
 * @param {Function} [options.promoteLoadedFn=promoteLoadedShadowCollection] Promotion seam.
 * @param {Function} [options.writeStateFn=writeDefragState] State writer seam.
 * @param {Number} [options.timestamp=Date.now()] Stable run timestamp.
 * @param {Function} [options.uuidFactory=crypto.randomUUID] Unique id factory.
 * @param {Function} [options.log=console.log] Log sink.
 * @returns {Promise<Object>} Repair result.
 */
export async function repairMemoryCoreCollectionViaResumableShadow({
    client, collectionName, collection, allIds = [], missingVectorIds = [],
    embedFn, embeddingFunction, statePath, stateBase = {}, resumeState = null,
    extractFn = extractMemoryCoreCollectionData, addDataFn = addCollectionData,
    listIdsFn = listCollectionIds, promoteLoadedFn = promoteLoadedShadowCollection,
    writeStateFn = writeDefragState, timestamp = Date.now(), uuidFactory = crypto.randomUUID,
    log = console.log
} = {}) {
    const sourceCount = allIds.length,
          baseState   = {...stateBase, collectionName, sourceCount};

    let shadowName = resumeState?.shadowName, shadowCollection, skipIds = [];

    const markState = extra => writeStateFn({statePath, state: {...baseState, ...extra, shadowName}});

    if (shadowName) {
        log(`   ♻️  '${collectionName}': resuming shadow load from '${shadowName}' (${resumeState.phase}).`);
        shadowCollection = await client.getCollection({name: shadowName, embeddingFunction});
        skipIds = await verifiedShadowIds({collection, allIds, missingVectorIds}, shadowCollection, listIdsFn);
    } else {
        shadowName = createSwapCollectionName(collectionName, 'shadow', {timestamp, uuid: uuidFactory()});
        await markState({phase: 'memory-core-repair-shadow-creating'});
        shadowCollection = await client.createCollection({
            name: shadowName, embeddingFunction, metadata: {"hnsw:space": "cosine"}
        });
    }

    let loadedCount = skipIds.length;

    await markState({phase: 'memory-core-repair-shadow-loading', loadedCount});

    const {unrecoverable, counts} = await extractFn({
        collection, allIds, missingVectorIds, embedFn, skipIds,
        collectData: false,
        onDataBatch: async (batchData, event = {}) => {
            await addDataFn({collection: shadowCollection, data: batchData, writeProgress: () => {}, log: () => {}});
            loadedCount += batchData.ids.length;
            await markState({phase: 'memory-core-repair-shadow-loading', loadedCount, counts: event.counts});
        },
        onProgress: event => log(formatMemoryCoreRepairProgress({collectionName, event}))
    });

    const isPartial  = unrecoverable.length > 0,
          promoteIds = isPartial ? await listIdsFn({collection: shadowCollection}) : allIds;

    if (isPartial && promoteIds.length === 0) {
        await markState(buildNonCleanRepairState({
            phase: 'memory-core-repair-aborted', loadedCount, unrecoverable, counts
        }));

        return {collectionName, aborted: true, unrecoverable, counts, shadowName, loadedCount, sourceCount}
    }

    await markState(isPartial
        ? buildNonCleanRepairState({
            phase               : 'memory-core-repair-shadow-loaded',
            loadedCount,
            counts,
            partial             : true,
            recoveredCount      : promoteIds.length,
            unrecoverable,
            normalizePreview    : false,
            includeUnrecoverable: true
        })
        : {phase: 'memory-core-repair-shadow-loaded', loadedCount, counts});

    log(isPartial
        ? `   🚚 '${collectionName}': partial shadow promotion starting for ${promoteIds.length}/${sourceCount} recovered row(s); ${unrecoverable.length} unrecoverable row(s) stay in parked source...`
        : `   🚚 '${collectionName}': shadow promotion starting for ${loadedCount} recovered row(s)...`);

    const promotion = await promoteLoadedFn({
        client, collectionName, shadowCollection, shadowName,
        sourceIds: promoteIds,
        embeddingFunction, statePath, stateBase,
        ...(isPartial ? {deleteParking: false} : {}),
        writeStateFn
    });

    log(isPartial
        ? `   ⚠️  '${collectionName}': partial shadow promotion complete; parked source retained as '${promotion.parkingName}'.`
        : `   ✅ '${collectionName}': shadow promotion complete.`);

    return {
        collectionName, promotion, counts, shadowName, loadedCount, sourceCount,
        ...(isPartial ? {partialPromoted: true, unrecoverable, recoveredCount: promoteIds.length} : {})
    }
}

/**
 * @summary Repairs Memory Core collections' missing stored-embeddings via FULL (uncapped) enumeration,
 * then promotes the recovered data through the existing shadow-promotion path.
 *
 * Intact rows copy their stored vectors. Rows missing vectors must be read without requesting
 * embeddings, then re-embedded. If some rows cannot be recovered, retain the parked source
 * and record the full manifest. No recovered rows means no promotion. Clear the durable marker
 * only when every collection finishes cleanly.
 *
 * The opt-in CLI requires quiescent writers throughout. Check every pending source before the first
 * extraction or shadow write. Both modes also verify staged rows before skipping them on resume.
 * These reads cannot exclude later writes.
 *
 * @param {Object} options
 * @param {Object} options.client Chroma client.
 * @param {String[]} options.collections MC collection names to repair.
 * @param {String} options.snapshotPath SQLite metadata snapshot path (the full-id enumeration source).
 * @param {String} options.persistDir HNSW persist dir (the vector-index-id source).
 * @param {Function} options.embedFn `documents -> embeddings` re-embedder (e.g. TextEmbeddingService.embedTexts).
 * @param {Object} options.embeddingFunction Chroma embedding function (dummy, for raw-vector moves).
 * @param {String} options.statePath Durable defrag-state marker path.
 * @param {Object} [options.stateBase={}] Stable fields written into every phase marker.
 * @param {Boolean} [options.dryRun=false] True extracts/re-embeds and reports counts without shadow promotion or state-marker writes.
 * @param {Function} [options.auditFn=auditChromaVectorCoverage] Enumeration seam (test injection).
 * @param {Function} [options.extractFn=extractMemoryCoreCollectionData] Extract + re-embed seam.
 * @param {Function} [options.repairCollectionFn=repairMemoryCoreCollectionViaResumableShadow] Mutating repair seam.
 * @param {Object|null} [options.resumeState=null] Resumable defrag state returned by `assertNoIncompleteDefragState`.
 * @param {Function} [options.clearStateFn=clearDefragState] Clears the durable marker on a fully successful repair.
 * @param {Function} [options.writeStateFn=writeDefragState] Rewrites explicit non-clean repair markers.
 * @param {Function} [options.log=console.log] Log sink.
 * @returns {Promise<{results: Object[]}>} Per collection: `{collectionName, promotion, counts}` on success,
 *   `{collectionName, dryRun: true, counts}` on clean dry-run,
 *   `{collectionName, partialPromoted: true, unrecoverable, counts}` when recovered rows were promoted but
 *   unrecoverable rows remain, or `{collectionName, aborted: true, unrecoverable, counts}` when fail-loud
 *   aborts the promotion/report.
 */
export async function repairMemoryCoreCollectionsViaFullEnumeration({
    client, collections, snapshotPath, persistDir, embedFn, embeddingFunction,
    statePath, stateBase = {}, dryRun = false,
    auditFn = auditChromaVectorCoverage, extractFn = extractMemoryCoreCollectionData,
    repairCollectionFn = repairMemoryCoreCollectionViaResumableShadow,
    resumeState = null, clearStateFn = clearDefragState, writeStateFn = writeDefragState,
    log = console.log
} = {}) {
    log(`   🔎 Enumerating Memory Core metadata/vector coverage for ${collections.length} collection(s)...`);
    const coverage = await auditFn({snapshotPath, persistDir, collectionNames: collections, includeFullIds: true});
    log(`   ✅ Coverage enumeration complete (${coverage.collections.length} coverage row(s)).`);
    const results = [];

    if (resumeState && (!resumeState.collectionName || !resumeState.shadowName)) {
        throw new Error(`repairMemoryCoreCollectionsViaFullEnumeration: resumable state phase '${resumeState.phase}' is missing collectionName or shadowName; manual recovery is required before rerun.`);
    }

    const resumeCollectionIndex = resumeState?.collectionName ? collections.indexOf(resumeState.collectionName) : -1;

    if (resumeState?.collectionName && resumeCollectionIndex === -1) {
        throw new Error(`repairMemoryCoreCollectionsViaFullEnumeration: resumable state targets '${resumeState.collectionName}', which is not in this run's collection list (${collections.join(', ')}).`);
    }

    const sources = [];

    for (let collectionIndex = 0; collectionIndex < collections.length; collectionIndex++) {
        const collectionName = collections[collectionIndex];

        if (!dryRun && resumeCollectionIndex > -1 && collectionIndex < resumeCollectionIndex) {
            log(`   ♻️  '${collectionName}': skipping collection before resumable state target '${resumeState.collectionName}'.`);
            continue;
        }

        const coverageRows = coverage.collections.filter(entry => entry.name === collectionName),
              collection   = await client.getCollection({name: collectionName, embeddingFunction});

        if (coverageRows.length === 0) {
            throw new Error(`repairMemoryCoreCollectionsViaFullEnumeration: no coverage row for '${collectionName}' — refusing to promote a collection the enumeration never saw.`);
        }

        const cov     = await verifyMemoryCoreRepairSource({collectionName, coverageRows, collection});
        let   skipIds = [];

        if (dryRun && resumeState?.collectionName === collectionName) {
            const shadow = await client.getCollection({name: resumeState.shadowName, embeddingFunction});
            skipIds = await verifiedShadowIds({collection, allIds: cov.allIds, missingVectorIds: cov.missingVectorIds}, shadow);
        }

        sources.push({collectionName, collection, cov, skipIds});
    }

    for (const {collectionName, collection, cov, skipIds} of sources) {
        const extractBase = {collection, allIds: cov.allIds, missingVectorIds: cov.missingVectorIds, embedFn};

        log(`   📦 '${collectionName}': metadata=${cov.metadataRowCount ?? cov.allIds?.length ?? 0}, vector=${cov.vectorIndexIdCount ?? cov.vectorIds?.length ?? 0}, missing=${cov.missingFromVectorCount ?? cov.missingVectorIds?.length ?? 0}, extra=${cov.extraInVectorCount ?? cov.extraVectorIds?.length ?? 0}`);

        if (dryRun) {
            const {unrecoverable, counts} = await extractFn({
                ...extractBase, skipIds,
                onProgress: event => log(formatMemoryCoreRepairProgress({collectionName, event}))
            });

            if (unrecoverable.length > 0) {
                log(`   ⚠️  '${collectionName}': DRY-RUN found ${unrecoverable.length} unrecoverable row(s) — no promotion attempted. Reasons: ${formatUnrecoverablePreview(unrecoverable)}. Counts: ${JSON.stringify(counts)}`);
                results.push({collectionName, dryRun: true, aborted: true, unrecoverable, counts});
            } else {
                log(`   🧪 '${collectionName}': DRY-RUN extraction/re-embed succeeded; no promotion attempted. Counts: ${JSON.stringify(counts)}`);
                results.push({collectionName, dryRun: true, counts});
            }
            continue;
        }

        const result = await repairCollectionFn({
            client, collectionName, ...extractBase, embeddingFunction, statePath, stateBase,
            resumeState: resumeState?.collectionName === collectionName ? resumeState : null,
            extractFn, writeStateFn, log
        });

        if (result.aborted) {
            log(`   ⚠️  '${collectionName}': ${result.unrecoverable.length} unrecoverable row(s) — aborting before promotion, but keeping resumable shadow '${result.shadowName}'. Reasons: ${formatUnrecoverablePreview(result.unrecoverable)}. Counts: ${JSON.stringify(result.counts)}`);
            results.push(result);
            break;
        }

        if (result.partialPromoted) {
            log(`   ⚠️  '${collectionName}': partial repair promoted ${result.recoveredCount}/${result.sourceCount} recovered row(s); ${result.unrecoverable.length} unrecoverable row(s) remain in retained parking '${result.promotion?.parkingName}'. Counts: ${JSON.stringify(result.counts)}`);
        }

        results.push(result);
    }

    // State-marker lifecycle (mirrors the KB path's end-of-run clearDefragState): rewriteCollectionViaShadowPromotion
    // wrote durable per-phase markers, so a fully successful repair MUST clear the marker — else the next run aborts
    // as DEFRAG_INCOMPLETE_STATE. Aborted/partial repairs instead rewrite explicit non-clean markers, preserving
    // either the active shadow resume handle or the retained parking collection + unrecoverable manifest.
    if (statePath && !dryRun) {
        if (anyRepairNonClean(results)) {
            const nonClean                             = results.filter(result => result.aborted || result.partialPromoted),
                  active                               = nonClean[0],
                  {aborted, partialPromoted, promoted} = partitionRepairResultNames(results),
                  unrecoverableByCollection            = Object.fromEntries(nonClean.map(result => [result.collectionName, result.unrecoverable || []]));

            await writeStateFn({statePath, state: buildNonCleanRepairState({
                ...stateBase,
                phase               : active?.partialPromoted ? 'memory-core-repair-partial-promoted' : 'memory-core-repair-aborted',
                collectionName      : active?.collectionName,
                shadowName          : active?.shadowName,
                parkingName         : active?.promotion?.parkingName,
                sourceCount         : active?.sourceCount,
                loadedCount         : active?.loadedCount,
                recoveredCount      : active?.recoveredCount,
                unrecoverable       : active?.unrecoverable,
                includeUnrecoverable: true,
                unrecoverableByCollection, aborted, partialPromoted, promoted
            })});
        } else {
            await clearStateFn({statePath});
        }
    }

    return {results};
}

const REPAIR_PROGRESS_PHASES = {
    start            : (e, c) => ['⏳', `extraction starting (total=${e.total}, intact=${c.intact || 0}, reEmbedded=${c.reEmbedded || 0}, unrecoverable=${c.unrecoverable || 0})`],
    'intact-extract' : (e, c) => ['⏳', `intact-vector extraction ${e.percent}% (${e.processed}/${e.total}; intact=${c.intact || 0})`],
    'missing-reembed': (e, c) => ['⏳', `missing-vector re-embed ${e.percent}% (${e.processed}/${e.total}; reEmbedded=${c.reEmbedded || 0}, unrecoverable=${c.unrecoverable || 0})`],
    complete         : (_, c) => ['✅', `extraction complete; counts ${JSON.stringify(c)}`]
};

/**
 * @summary Formats progress events from Memory Core repair extraction for operator terminals.
 * @param {Object} options
 * @param {String} options.collectionName Collection currently being repaired.
 * @param {Object} options.event Progress event emitted by `extractMemoryCoreCollectionData`.
 * @param {Date|String|Number} [options.now=new Date()] Timestamp source for log correlation.
 * @returns {String}
 */
export function formatMemoryCoreRepairProgress({collectionName, event, now = new Date()} = {}) {
    const [icon, detail] = REPAIR_PROGRESS_PHASES[event.phase]?.(event, event.counts || {})
        || ['⏳', `${event.phase || 'progress'} ${event.percent ?? '?'}% (${event.processed ?? '?'}/${event.total ?? '?'})`];

    return `   [${new Date(now).toISOString()}] ${icon} '${collectionName}': ${detail}`
}

/**
 * @summary Normalizes structured and legacy unrecoverable entries for state/log consumers.
 * @param {String|Object} entry Unrecoverable row entry.
 * @returns {Object} Structured unrecoverable row entry.
 */
export function normalizeUnrecoverableEntry(entry) {
    if (!entry || typeof entry !== 'object') return {id: String(entry), reason: 'unknown'};

    return {
        id    : String(entry.id ?? ''),
        reason: entry.reason || 'unknown',
        ...(entry.message ? {message: String(entry.message)} : {})
    }
}

/**
 * @summary Creates the bounded structured preview stored in defrag abort state markers.
 * @param {Array<String|Object>} [entries=[]] Unrecoverable rows.
 * @param {Number} [limit=20] Maximum preview entries.
 * @returns {Object[]} Structured unrecoverable row entries.
 */
export function createUnrecoverablePreview(entries = [], limit = 20) {
    return entries.slice(0, limit).map(entry => normalizeUnrecoverableEntry(entry))
}

/**
 * @summary Formats a bounded operator-facing unrecoverable reason preview for terminal logs.
 * @param {Array<String|Object>} [entries=[]] Unrecoverable rows.
 * @param {Object} [options]
 * @param {Number} [options.limit=5] Maximum entries to include inline.
 * @returns {String}
 */
export function formatUnrecoverablePreview(entries = [], {limit = 5} = {}) {
    const preview = createUnrecoverablePreview(entries, limit);

    if (preview.length === 0) {
        return 'none'
    }

    const formatted = preview.map(entry => {
        const message = entry.message ? `: ${entry.message}` : '';
        return `${entry.id} (${entry.reason}${message})`
    });

    if (entries.length > preview.length) {
        formatted.push(`+${entries.length - preview.length} more`);
    }

    return formatted.join('; ')
}

/**
 * @summary True when any repair result is non-clean (aborted or partial-promoted).
 *
 * The CLI must exit non-zero for both classes: aborted means no promotion happened; partial-promoted means
 * recovered rows were promoted durably, but unrecoverable rows remain in a retained parked source. That
 * non-zero exit is the immune-system signal of record: the process supervisor observes the failed maintenance
 * run and escalates it to an operator page, while the retained parked source stays available for
 * unrecoverable-residue inspection.
 *
 * This is the single operator-facing fail-loud predicate; it subsumes the older aborted-only check, because an
 * aborted OR partial-promoted collection is never a clean repair. It mirrors the KB extractionErrors /
 * hasRestoreErrors discipline rather than reporting success on a non-clean repair.
 *
 * @param {Object[]} [results=[]] Per-collection results from `repairMemoryCoreCollectionsViaFullEnumeration`.
 * @returns {Boolean}
 */
export function anyRepairNonClean(results = []) {
    return results.some(result => result?.aborted === true || result?.partialPromoted === true);
}

/**
 * @summary Applies the AUTONOMOUS accepted-loss settlement over a non-clean repair result set and — when EVERY
 * non-clean collection self-settles — resolves the durable defrag state marker so the next maintenance pass is
 * not blocked as `DEFRAG_INCOMPLETE_STATE`. A clean process exit is not enough: the repair already wrote a
 * `memory-core-repair-partial-promoted` / `-aborted` marker, so a settled run must clear it or the next run aborts.
 *
 * Pure orchestration over injected I/O (`appendFn` / `clearFn`): runs `resolveAutonomousRepairExit`; if
 * `allSettled`, carries each collection's retained-parking context into the durable `auto-accepted-loss` audit
 * record (the audit log becomes the inspection surface that replaces the cleared marker), appends it, then clears
 * the marker. Zero operator-ack, no runtime escalate. Returns `{settled:false}` (no mutation) when any collection
 * is heal-path / systemic-fault, so the caller keeps the loud non-clean exit.
 *
 * @param {Object} options
 * @param {Object[]} options.results Per-collection repair results.
 * @param {String} options.statePath The defrag state-marker path (cleared on full settlement).
 * @param {String} options.auditDir The durable audit-log directory.
 * @param {Function} [options.normalizeResidue=normalizeUnrecoverableEntry]
 * @param {String} [options.provider='']
 * @param {Number|String} [options.contextBudget='']
 * @param {String} [options.strategyVersion=AiConfig.memoryRepair.strategyVersion]
 * @param {Function} [options.appendFn=appendAutoAcceptedLoss] Audit-append seam (test injection).
 * @param {Function} [options.writeAcceptedLossStateFn=writeAutoAcceptedLossState] Latest-state marker seam.
 * @param {Function} [options.clearFn=clearDefragState] Marker-clear seam (test injection).
 * @param {Function} [options.writeLog] Optional logger, called with the settled-collection count.
 * @param {Function} [options.now] Injectable timestamp factory for deterministic tests.
 * @returns {Promise<Object>} `{settled, perCollection}` — `settled` true iff every non-clean collection auto-settled and the marker was cleared.
 */
export async function applyAutonomousSettlement({
    results, statePath, auditDir,
    normalizeResidue         = normalizeUnrecoverableEntry,
    provider                 = '',
    contextBudget            = '',
    strategyVersion          = AiConfig.memoryRepair.strategyVersion,
    appendFn                 = appendAutoAcceptedLoss,
    writeAcceptedLossStateFn = writeAutoAcceptedLossState,
    clearFn                  = clearDefragState,
    now                      = () => new Date().toISOString(),
    writeLog
} = {}) {
    const {allSettled, perCollection} = resolveAutonomousRepairExit({results, normalizeResidue, provider, contextBudget, strategyVersion});

    if (!allSettled) return {settled: false, perCollection};

    const resultList         = Array.isArray(results) ? results : [],
          settledCollections = [];

    for (const {collectionName, reasonCode, auditRecord} of perCollection) {
        const result                                                                = resultList.find(item => item?.collectionName === collectionName),
              auditEntry                                                            = {...auditRecord, collectionName, parkingName: result?.promotion?.parkingName ?? null},
              {fingerprint, acceptedIds, residueCount, collectionSize, parkingName} = auditEntry;

        await appendFn(auditEntry, {dir: auditDir});
        settledCollections.push({collectionName, reasonCode, fingerprint, acceptedIds, residueCount, collectionSize, parkingName});
    }

    await writeAcceptedLossStateFn({
        schemaVersion  : ACCEPTED_LOSS_STATE_SCHEMA_VERSION,
        type           : 'auto-accepted-loss-state',
        phase          : 'memory-core-repair-recovered-with-accepted-loss',
        settledAt      : now(),
        auditPath      : getAcceptedLossAuditFilePath(auditDir),
        defragStatePath: statePath,
        collectionCount: settledCollections.length,
        collections    : settledCollections
    }, {dir: auditDir});

    // Resolve the non-clean marker the repair wrote — the run is now genuinely settled across runs, not just for
    // this process's exit code.
    await clearFn({statePath});
    writeLog?.(perCollection.length);

    return {settled: true, perCollection};
}

/**
 * @summary Formats one Memory Core repair collection result line for operator CLI output.
 * @param {Object} result Per-collection repair result.
 * @param {Boolean} dryRun Whether the CLI ran in dry-run mode.
 * @returns {String}
 */
function formatMemoryCoreResultStatus(result, dryRun) {
    const counts = JSON.stringify(result.counts);

    if (result.aborted)         return `   ⚠️  ${result.collectionName}: ${dryRun ? 'DRY-RUN WOULD ABORT' : 'ABORTED'} — ${result.unrecoverable.length} unrecoverable row(s); counts ${counts}`;
    if (result.partialPromoted) return `   ⚠️  ${result.collectionName}: PARTIAL PROMOTED — ${result.recoveredCount}/${result.sourceCount} recovered row(s), ${result.unrecoverable.length} unrecoverable row(s), parked source retained at ${result.promotion?.parkingName}; counts ${counts}`;

    return dryRun
        ? `   🧪 ${result.collectionName}: dry-run report clean; no promotion; counts ${counts}`
        : `   ✅ ${result.collectionName}: repaired + promoted; counts ${counts}`;
}

/**
 * @summary Extracts one chunk of collection rows with item-by-item rescue fallback on corrupted embeddings.
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {String[]} options.chunk Batch of IDs to fetch.
 * @param {Function} options.appendRows Accumulator callback receiving Chroma get payloads.
 * @returns {Promise<void>}
 */
async function extractCollectionChunk({collection, chunk, appendRows}) {
    try {
        appendRows(await collection.get({ids: chunk, include: FETCH_INCLUDE}));
        console.log('ok');
    } catch (e) {
        console.log(`\n     ⚠️ Chunk failed (${e.message}). Falling back to item-by-item extraction...`);
        let rescued = 0;

        for (const id of chunk) {
            try {
                const singleData = await collection.get({ids: [id], include: FETCH_INCLUDE});
                if (singleData.ids.length > 0) {
                    appendRows(singleData);
                    rescued++;
                }
            } catch {
                // Silently skip corrupted ghost entries to avoid log spam
            }
        }
        console.log(`     ✅ Rescued ${rescued} items. Skipped ${chunk.length - rescued} corrupted ghost entries.`);
    }
}

/**
 * Main execution function for the defragmentation process.
 *
 * It orchestrates the Snapshot -> Extract -> Shadow Load -> Promote -> Cleanup pipeline.
 *
 * Key details:
 * - Uses a dummy embedding function to bypass ChromaDB's validation when moving raw embeddings.
 * - Fails closed for Memory Core until safe multi-collection promotion exists.
 * - Implements batch processing for memory efficiency during the restore phase.
 * - Uses heuristics (UUIDv4 pattern matching) to identify orphaned directories safely.
 *
 * @async
 * @returns {Promise<void>}
 * @keywords chromadb, maintenance, defragmentation, memory-core, knowledge-base, optimization
 */
async function defragChromaDB() {
    program
        .name('defragChromaDB')
        .description('Defragment ChromaDB instances by rewriting data and cleaning orphaned files.')
        .requiredOption('-t, --target <name>', 'Database target (knowledge-base, memory-core)')
        .option('--allow-memory-core', 'Opt in to the Memory Core repair-defrag path (default: fails closed)')
        .option('--dry-run', 'For memory-core, run full enumeration/extraction report without shadow promotion')
        .parse(process.argv);

    const options    = program.opts();
    const targetName = options.target;

    console.log(`🧹 Starting Defragmentation for target: ${targetName}`);

    try {
        await loadTopLevelAiConfig();

        const config    = await loadConfig(targetName);
        const statePath = resolveDefragStatePath({targetName});

        assertDefragTargetSupported({targetName, allowMemoryCore: options.allowMemoryCore});
        const resumeState = await assertNoIncompleteDefragState({
            statePath,
            allowedPhases: targetName === 'memory-core' && options.allowMemoryCore ? [
                'memory-core-repair-shadow-loading',
                'memory-core-repair-shadow-loaded',
                'memory-core-repair-aborted'
            ] : []
        });

        const DB_PATH = config.path;

        if (!DB_PATH) {
            throw new Error(`Config for ${targetName} is missing a valid 'path' property.`);
        }

        console.log(`   📂 Database Path: ${DB_PATH}`);
        console.log(`   🔌 Host: ${config.host}:${config.port}`);
        console.log(`   📚 Collections: ${config.collections.join(', ')}`);

        // 0. Validation
        if (!await fs.pathExists(DB_PATH)) {
            console.error(`❌ Database path not found: ${DB_PATH}`);
            process.exit(1);
        }

        // 0.1 Initial Size Check
        const initialSize = await getDirSize(DB_PATH);
        console.log(`   📊 Initial Size: ${formatMb(initialSize)} MB`);

        // 1. Pre-Nuke Snapshot (Defrag-Internal Safety)
        // Fast physical copy preserving exact HNSW index state. This is defrag-exclusive —
        // it is NOT the canonical backup. For portable JSONL snapshots see `ai/scripts/maintenance/backup.mjs`.
        // Peer architecture: neither script calls the other.
        const timestamp  = Date.now(),
              backupRoot = path.resolve(PROJECT_ROOT, 'dist', 'chromadb-backups', targetName),
              backupPath = path.join(backupRoot, `backup-${timestamp}`);

        console.log(`\n1️⃣  Creating pre-nuke snapshot at ${backupPath}...`);
        await fs.ensureDir(backupRoot);
        await fs.copy(DB_PATH, backupPath);
        console.log(`   ✅ Pre-nuke snapshot created (defrag-exclusive, not the canonical backup).`);

        // 1.1 Cleanup Old Backups
        await cleanOldBackups(backupRoot, resolveDefragSnapshotRetention());

        // 2. Connect
        console.log(`\n2️⃣  Connecting to ChromaDB...`);
        const client = new ChromaClient({host: config.host, port: config.port});

        // Dummy embedding function — single source of truth: Tier-1 AiConfig.dummyEmbeddingFunction.
        // Satisfies the Chroma client for raw embeddings without re-generating via a provider.
        const dummyEf = AiConfig.dummyEmbeddingFunction;

        // 2.5 Memory Core repair-defrag path (explicit --allow-memory-core opt-in).
        // MC cannot use the KB extract/promote below — its missing-vector rows throw on stored-embedding
        // export — so it runs the dedicated full-enumeration repair (extract intact + re-embed missing)
        // against the pre-nuke snapshot, then shadow-promotes the recovered data. The orchestration clears the
        // defrag state marker on clean success (or rewrites an explicit aborted marker on a partial repair)
        // before this branch returns ahead of the KB path.
        if (targetName === 'memory-core') {
            const dryRun = options.dryRun === true;

            console.log(dryRun
                ? `\n3️⃣  Memory Core repair-defrag DRY-RUN: full-enumeration extract + re-embed report (no shadow promotion)...`
                : `\n3️⃣  Memory Core repair-defrag: full-enumeration extract + re-embed + shadow-promote...`);
            const {default: TextEmbeddingService} = await import('../../services/memory-core/TextEmbeddingService.mjs');
            // Prevent oversized-document data loss: truncate each document to the embedding token budget so a
            // document that exceeds the provider context recovers with a (slightly lossy) vector instead of
            // falling out of recovery as unrecoverable. The safe-budget leaf is read at the use site.
            const embedBudgetTokens = AiConfig.localModels.embedding.safeProcessingLimitTokens;
            const {results}         = await repairMemoryCoreCollectionsViaFullEnumeration({
                client,
                collections      : config.collections,
                snapshotPath     : path.join(backupPath, 'chroma.sqlite3'),
                persistDir       : backupPath,
                embedFn          : docs => TextEmbeddingService.embedTexts(docs.map(doc => truncateToEmbedTokenBudget(doc, embedBudgetTokens)), config.embeddingProvider),
                embeddingFunction: dummyEf,
                statePath,
                stateBase        : {targetName},
                dryRun,
                resumeState
            });

            results.forEach(result => console.log(formatMemoryCoreResultStatus(result, dryRun)));
            console.log(`   📊 Final Size: ${formatMb(await getDirSize(DB_PATH))} MB`);

            // Fail loud at the operator boundary: non-clean repair work is NOT a successful repair
            // (mirrors the KB extractionErrors / hasRestoreErrors -> process.exit(1) discipline below).
            if (anyRepairNonClean(results)) {
                // Autonomous accepted-loss settlement (zero operator-ack, no runtime escalate): when EVERY
                // non-clean collection's residue is bounded AND deterministically-terminal, self-settle it —
                // record a durable audit entry per collection AND clear the non-clean defrag marker (so the next
                // run is not blocked as DEFRAG_INCOMPLETE_STATE), then exit clean with no human. Transient residue
                // (heal-path → the data-recovery actuator) or a systemic-fault (mass terminal = a misconfigured
                // embedder, frozen) keeps the loud non-clean exit below.
                if (!dryRun) {
                    const auditDir   = path.dirname(statePath),
                          settlement = await applyAutonomousSettlement({
                              results, statePath, auditDir,
                              provider     : config.embeddingProvider,
                              contextBudget: embedBudgetTokens,
                              writeLog     : settledCount => console.log(`   ♻️  Autonomous accepted-loss: all ${settledCount} non-clean collection(s) held only bounded, deterministically-terminal residue — settled + recorded to ${path.join(auditDir, 'auto-accepted-loss.jsonl')} and ${path.join(auditDir, 'auto-accepted-loss-state.json')}, and the defrag marker cleared so the next run is unblocked. No operator page; zero ack.`)
                          });

                    if (settlement.settled) return;
                }

                const {aborted: abortedNames, partialPromoted: partialNames, nonClean: nonCleanNames} = partitionRepairResultNames(results);
                console.error(dryRun
                    ? `❌ Memory Core repair dry-run found unrecoverable rows for ${abortedNames.join(', ')} — no promotion was attempted; resolve the unrecoverable rows before running the mutating repair. Counts and reasons logged above.`
                    : `❌ Memory Core repair non-clean for ${nonCleanNames.join(', ')} (aborted: ${abortedNames.join(', ') || 'none'}; partial-promoted: ${partialNames.join(', ') || 'none'}) — recovered rows are durable where partial-promoted, but this is NOT a successful repair. Resolve unrecoverable rows using the retained parking/source state. Counts and reasons logged above.`);
                process.exit(1);
            }
            return;
        }

        // 3. Extract All Data (Multi-Collection)
        console.log(`\n3️⃣  Fetching data from all collections...`);
        const buffer           = {};
        let   extractionErrors = false;

        for (const colName of config.collections) {
            console.log(`   Processing collection: ${colName}`);
            try {
                const collection = await client.getCollection({name: colName, embeddingFunction: dummyEf});
                console.log(`     Found ${await collection.count()} items.`);

                const colData    = {ids: [], embeddings: [], metadatas: [], documents: []},
                      appendRows = src => ['ids', ...FETCH_INCLUDE].forEach(key => colData[key].push(...src[key])),
                      // 3.1 Fetch all IDs first (avoids HNSW index to prevent "Error finding id")
                      allIds     = await listCollectionIds({collection});

                console.log(`     Fetched ${allIds.length} IDs. Now extracting data...`);

                // 3.2 Fetch full data in chunks, with graceful fallback for corrupted embeddings
                const chunkSize = 500;
                for (let i = 0; i < allIds.length; i += chunkSize) {
                    const chunk = allIds.slice(i, i + chunkSize);
                    process.stdout.write(`     Extracting data for IDs ${i} to ${i + chunk.length}... `);
                    await extractCollectionChunk({collection, chunk, appendRows});
                }

                buffer[colName] = colData;
            } catch (e) {
                console.warn(`     ⚠️ Could not fetch collection ${colName} (might not exist yet): ${e.message}`);
                extractionErrors = true;
                buffer[colName]  = null; // Mark as empty/missing
            }
        }

        if (extractionErrors) {
            console.error('❌ Critical errors during extraction. Aborting before destructive actions.');
            process.exit(1);
        }

        // 4. Shadow Load + Promote
        // Load a replacement collection first, then perform the bounded live->parking /
        // shadow->canonical rename pair. The canonical collection is never deleted up-front.
        console.log(`\n4️⃣  Rewriting Collections via Shadow Promotion...`);
        let hasRestoreErrors = false;

        for (const colName of config.collections) {
            try {
                const data = buffer[colName];
                if (!data || data.ids.length === 0) {
                    console.log(`   Skipping ${colName} (No data)`);
                    continue;
                }

                console.log(`   Rewriting ${colName}...`);
                const result = await rewriteCollectionViaShadowPromotion({
                    client, collectionName: colName, data, embeddingFunction: dummyEf, statePath,
                    stateBase: {targetName, dbPath: DB_PATH, snapshotPath: backupPath, startedAt: new Date(timestamp).toISOString()}
                });

                console.log(`     Promoted ${result.shadowName} to ${colName}.`);
                if (result.parkingDeleted) console.log(`     Deleted parked pre-defrag collection ${result.parkingName}.`);
                else console.warn(`     Parked pre-defrag collection remains for manual cleanup: ${result.parkingName}.`);
            } catch (e) {
                console.error(`❌ Failed to restore ${colName}: ${e.message}`);
                hasRestoreErrors = true;
            }
        }

        if (hasRestoreErrors) {
            console.error('\n⚠️ Completed with errors in some collections.');
            process.exit(1);
        }

        await clearDefragState({statePath});

        // 5. Cleanup (Physical)
        // Keep-set is the authoritative live-SEGMENT-id registry, not the recreated
        // collection ids: on-disk UUID dirs are segment-named (disjoint from collection
        // ids), and the unified store shares one persist dir across subsystems, so a
        // collection-id / single-target keep-set deletes live data.
        console.log(`\n5️⃣  Cleaning up orphaned segment directories...`);
        const liveSegmentIds = resolveLiveSegmentIds({dbPath: DB_PATH});
        console.log(`   Live segments: ${liveSegmentIds.size}`);

        const {kept, removed} = await cleanOrphanedSegmentDirs({dbPath: DB_PATH, liveSegmentIds});
        console.log(`   Kept ${kept.length} live segment dirs; removed ${removed.length} orphans.`);

        // 6. Vacuum (SQLite)
        console.log(`\n6️⃣  Vacuuming SQLite Database...`);
        vacuumSqlite(DB_PATH);

        console.log(`\n🎉 Defragmentation Complete!`);

        // Final Size Check & Reporting
        const finalSize        = await getDirSize(DB_PATH),
              reduction        = initialSize - finalSize,
              reductionPercent = initialSize > 0 ? (reduction / initialSize) * 100 : 0;

        console.log(`   📉 Initial Size : ${formatMb(initialSize)} MB`);
        console.log(`   📉 Final Size   : ${formatMb(finalSize)} MB`);
        console.log(`   🔥 Reduction    : ${formatMb(reduction)} MB (${reductionPercent.toFixed(1)}%)`);

    } catch (e) {
        console.error(`\n❌ Fatal Error: ${e.message}`);
        console.error(e.stack);
        process.exit(1);
    }
}

/**
 * Runs the standalone defrag CLI under the shared heavy-maintenance lease.
 *
 * The exported defrag implementation remains lease-free for tests and controlled
 * module callers. Only direct CLI execution acquires the cross-process lease, so a
 * manually started defrag is visible to the orchestrator before other heavy tasks run.
 *
 * @param {Object} options
 * @param {Function} [options.runDefrag=defragChromaDB] Defrag implementation seam.
 * @param {Function} [options.withLease=withHeavyMaintenanceLease] Lease wrapper seam.
 * @param {Object} [options.output=console] Terminal sink.
 * @param {Function} [options.exit=process.exit] Exit hook.
 * @returns {Promise<*>}
 */
export async function runDefragChromaDBCli({
    runDefrag = defragChromaDB,
    withLease = withHeavyMaintenanceLease,
    output    = console,
    exit      = code => process.exit(code)
} = {}) {
    let outcome;

    try {
        outcome = await withLease(
            () => runDefrag(),
            {
                leasePath   : resolveHeavyMaintenanceLeasePath({dataDir: AiConfig.orchestrator.dataDir}),
                owner       : 'defrag',
                reason      : 'manual-cli',
                staleAfterMs: AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs,
                metadata    : {script: 'ai/scripts/maintenance/defragChromaDB.mjs'}
            }
        );
    } catch (error) {
        output.error('❌ Defrag lease acquisition failed:', error);
        return exit(1)
    }

    if (outcome?.status === 'held') {
        const held = outcome.lease;
        output.log(`⏸️  Deferred: heavy-maintenance lease held by '${held.owner}' (reason='${held.reason}', pid=${held.pid}, acquiredAt=${held.acquiredAt}).`);
        output.log('   This script will not run while another heavy-maintenance task is active. Re-invoke once the active owner completes.');
        return exit(0)
    }

    return exit(0)
}

if (isEntryModule(import.meta.url)) {
    runDefragChromaDBCli();
}
