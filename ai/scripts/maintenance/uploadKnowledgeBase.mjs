import {execFile}      from 'child_process';
import fs              from 'fs-extra';
import os              from 'os';
import path            from 'path';
import {promisify}     from 'util';
import {fileURLToPath} from 'url';

import {closeBundlePayload, openBundlePayload} from '../../services/shared/bundlePayload.mjs';

// Neo namespace bootstrap (entry-point invariant). `Neo` + `core/_export` populate
// `globalThis.Neo` so that `ai/services.mjs` → Compare.mjs `Neo.gatekeep` resolves.
import Neo       from 'neo.mjs/src/Neo.mjs';
import * as core from 'neo.mjs/src/core/_export.mjs';

import AiConfig from '../../config.mjs';
import kbConfig from '../../mcp/server/knowledge-base/config.mjs';

import {
    KB_DatabaseService,
    KB_LifecycleService
} from '../../services.mjs';

import {resolveTenantIsolationConfig} from '../../services/knowledge-base/VectorService.mjs';
import {isChromaConnectionError}      from '../../services/shared/vector/chromaClientPrimitives.mjs';

import {
    ARTIFACT_BASENAME,
    ARTIFACT_META_FILENAME,
    ARTIFACT_SCHEMA_VERSION,
    ARTIFACT_VECTORS_FILENAME,
    EXPORT_ARTIFACT_SUBDIR,
    EXPORT_RECEIPT_FILENAME,
    KB_BACKUP_FILE_PREFIX,
    assertCollectionScopedArtifact,
    assertTenantScopedRows,
    assertValidContainerName,
    buildExportReceipt,
    packArtifactToV2,
    verifyStagedExportHandoff
} from './knowledgeBaseArtifact.mjs';
import {isEntryModule} from '../../services/shared/isEntryModule.mjs';

const execFileAsync     = promisify(execFile);
const DOCKER_MAX_BUFFER = 16 * 1024 * 1024;
const CONTAINER_SCRIPT  = '/app/ai/scripts/maintenance/uploadKnowledgeBase.mjs';
const SAFE_TAG_PATTERN  = /^[0-9A-Za-z._-]+$/;
const CHROMA_CONNECT_RE = /Failed to connect to chromadb|ChromaConnectionError|ECONNREFUSED|Knowledge base collection resolve failed/i;

/**
 * @module ai/scripts/maintenance/uploadKnowledgeBase
 * @summary Packages the Knowledge Base ChromaDB collection into a collection-scoped release
 * artifact and uploads it to the matching GitHub Release.
 *
 * ## Why collection-scoped
 *
 * The release artifact carries ONLY the public `neo-knowledge-base` ChromaDB collection,
 * exported as portable JSONL via the canonical `ai/services.mjs` SDK boundary
 * (`KB_DatabaseService.manageDatabaseBackup({action: 'export'})` — the same path
 * `ai/scripts/maintenance/backup.mjs` uses). It never bundles the `.neo-ai-data` data
 * directory, which holds private Memory Core memories, the graph SQLite, and the A2A
 * mailbox. A defense-in-depth assertion (`assertCollectionScopedArtifact`) fails the upload
 * if any Memory Core collection or a `sqlite/` payload leaks into the staged artifact.
 *
 * Tenant repositories share that collection, told apart only by `metadata.tenantId`, so the export
 * reads the default tenant alone (`defaultTenantOnly`) and `assertTenantScopedRows` refuses any staged
 * row of another tenant before anything is packaged. The meta records what shipped (`tenantScope`).
 *
 * ## Artifact shape (schema v2)
 *
 * The artifact is a zip of a staging directory containing exactly three entries:
 * - `knowledge-base-backup-<ISO-timestamp>.jsonl` — the collection export, **without** `embedding`.
 * - `kb-vectors-fp16.bin` — the embeddings as a packed row-major `fp16` buffer, paired to the JSONL
 *   rows by index. ~97% of a v1 artifact was embeddings serialized as decimal TEXT; the vectors
 *   still ship in full, so the raw-vectors / no-re-embed guarantee is unchanged.
 * - `kb-artifact-meta.json` — `embeddingProvider` + `dimension` provenance so a download-side
 *   recall mismatch (model/dimension drift against the shipped raw vectors) is detectable, plus the
 *   `recordCount` + order digest the consumer needs to decode the sidecar safely.
 *
 * ## Containerized Agent OS export handoff
 *
 * On the canonical Docker Agent OS plane, `chroma` listens on the internal Compose network
 * (`chroma:8000`) while host loopback `127.0.0.1:8000` stays unbound. The host holds the Engine
 * checkout, `zip`, and `gh` credentials; the running `orchestrator` / `kb-server` container holds
 * Node + `KB_DatabaseService` + internal Chroma access. Three explicit invocation modes preserve
 * that trust boundary without exposing host ports or modifying Compose bindings:
 *
 * 1. **Direct host loopback** (non-Docker hosts where host Chroma is reachable):
 *    `npm run ai:post-release-sync -- --target-repo-root /absolute/path/to/neo`
 * 2. **Automated containerized export handoff** (canonical Docker Agent OS plane):
 *    `npm run ai:post-release-sync -- --target-repo-root /absolute/path/to/neo --chroma-container neo-local-agent-os-orchestrator-1`
 * 3. **Two-step offline handoff** (stage inside `orchestrator` / `kb-server`, verify & upload on host):
 *    - Container: `node /app/ai/scripts/maintenance/uploadKnowledgeBase.mjs --export-only --export-dir /tmp/kb-release-export --tag <version>`
 *    - Host copy: `docker cp <container>:/tmp/kb-release-export /tmp/kb-release-export`
 *    - Host upload: `npm run ai:post-release-sync -- --target-repo-root /absolute/path/to/neo --from-export /tmp/kb-release-export`
 *
 * Across the container-to-host boundary, `--export-only` emits `<exportDir>/artifact/` (strictly the
 * 3 v2 files) plus `<exportDir>/kb-export-receipt.json`. Before zipping or uploading, the host
 * independently re-runs `assertCollectionScopedArtifact`, `assertTenantScopedRows` against its own
 * default tenant, verifies exact row-count parity with the receipt, and validates vector integrity
 * via `rehydrateArtifactFromV2` on a scratch copy so the original 3 files remain untouched.
 *
 * ## Pipeline position
 *
 * Invoked by `ai/scripts/lifecycle/postReleaseSync.mjs` after the GitHub Release is created and
 * Engine preflight passes. The canonical artifact basename is shared with `downloadKnowledgeBase.mjs`
 * via `knowledgeBaseArtifact.mjs`.
 *
 * @see ai/scripts/maintenance/downloadKnowledgeBase.mjs
 * @see ai/scripts/maintenance/backup.mjs
 * @see ai/services/knowledge-base/DatabaseService.mjs
 */

const __filename   = fileURLToPath(import.meta.url);
const __dirname    = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

/**
 * Reads `package.json` for the release tag. Best-effort `npm_package_version` first so the
 * value matches the invoking npm context, then a direct read of the repo `package.json`.
 *
 * @returns {Promise<String>} The semver version string.
 */
async function resolveVersion() {
    const fromEnv = process.env.npm_package_version;
    if (fromEnv) {
        return fromEnv;
    }
    const pkg = await fs.readJson(path.join(PROJECT_ROOT, 'package.json'));
    return pkg.version;
}

/**
 * @summary Counts non-empty JSONL records without splitting Unicode text. Used both for the metadata
 * `recordCount` stamp and as a guard against shipping an empty artifact.
 *
 * @param {String} filePath Absolute path to a `.jsonl` file.
 * @returns {Promise<Number>}
 */
async function countJsonlRecords(filePath) {
    const rl    = openBundlePayload(filePath);
    let   count = 0;
    try {
        for await (const line of rl) {
            if (line.trim()) {
                count++;
            }
        }
    } finally {
        closeBundlePayload(rl)
    }
    return count;
}

/**
 * @summary Parses CLI arguments for `uploadKnowledgeBase.mjs`, failing closed on unknown,
 * incomplete, malformed, or mutually exclusive flags.
 *
 * Supported modes:
 * - Default (no mode flag): direct host-loopback Chroma export + zip + upload.
 * - `--export-only --export-dir <dir> --tag <version>`: stage 3-file v2 artifact + structured
 *   export receipt without zipping or calling `gh`.
 * - `--from-export <dir>`: verify a staged export handoff on the host, zip, and upload.
 * - `--chroma-container <name>`: drive `--export-only` inside a running Brain container via
 *   `docker exec` + `docker cp`, verify on the host, zip, and upload.
 *
 * @param {String[]} [argv=[]] Arguments after the script path.
 * @returns {{exportOnly: Boolean, exportDir: String|null, fromExport: String|null, chromaContainer: String|null, tagName: String|undefined}}
 * @throws {Error} On unknown flags, missing/invalid values, or conflicting mode combinations.
 */
export function parseUploadArgs(argv = []) {
    if (!Array.isArray(argv)) {
        throw new Error('Invalid CLI arguments: expected an array.');
    }

    const parsed = {
        exportOnly     : false,
        exportDir      : null,
        fromExport     : null,
        chromaContainer: null,
        tagName        : undefined
    };

    const readValue = (flag, index) => {
        const value = argv[index + 1];

        if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) {
            throw new Error(`Flag '${flag}' requires a non-empty value.`);
        }

        return value;
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '--export-only') {
            parsed.exportOnly = true;
        } else if (arg === '--export-dir') {
            if (parsed.exportDir !== null) {
                throw new Error("Duplicate flag '--export-dir'.");
            }
            parsed.exportDir = readValue(arg, i++);
        } else if (arg === '--from-export') {
            if (parsed.fromExport !== null) {
                throw new Error("Duplicate flag '--from-export'.");
            }
            parsed.fromExport = readValue(arg, i++);
        } else if (arg === '--chroma-container') {
            if (parsed.chromaContainer !== null) {
                throw new Error("Duplicate flag '--chroma-container'.");
            }
            parsed.chromaContainer = assertValidContainerName(readValue(arg, i++));
        } else if (arg === '--tag') {
            if (parsed.tagName !== undefined) {
                throw new Error("Duplicate flag '--tag'.");
            }
            const tag = readValue(arg, i++);

            if (!SAFE_TAG_PATTERN.test(tag)) {
                throw new Error(`Invalid release tag ${JSON.stringify(tag)}: expected /^[0-9A-Za-z._-]+$/.`);
            }
            parsed.tagName = tag;
        } else {
            throw new Error(`Unknown or unexpected argument: ${JSON.stringify(arg)}.`);
        }
    }

    const activeModes = [
        parsed.exportOnly      ? '--export-only' : null,
        parsed.fromExport      ? '--from-export' : null,
        parsed.chromaContainer ? '--chroma-container' : null
    ].filter(Boolean);

    if (activeModes.length > 1) {
        throw new Error(`Conflicting flags: ${activeModes.join(' and ')} are mutually exclusive.`);
    }

    if (parsed.exportDir && !parsed.exportOnly) {
        throw new Error("'--export-dir' may only be used together with '--export-only'.");
    }

    if (parsed.exportOnly && !parsed.exportDir) {
        throw new Error("'--export-only' requires '--export-dir <directory>'.");
    }

    return parsed;
}

/**
 * @summary Detects whether a Knowledge Base export error indicates an unreachable Chroma endpoint.
 * @param {Error} error
 * @returns {Boolean}
 * @private
 */
function isChromaUnreachableError(error) {
    return isChromaConnectionError(error) ||
        isChromaConnectionError(error?.cause) ||
        CHROMA_CONNECT_RE.test(String(error?.message ?? ''));
}

/**
 * @summary Builds an actionable fail-closed error when host loopback Chroma cannot be reached and
 * no containerized export handoff was configured.
 * @param {Object} options
 * @param {Error}  options.cause
 * @param {String} options.endpoint
 * @param {String} options.resolvedTag
 * @returns {Error}
 * @private
 */
function createUnreachableChromaError({cause, endpoint, resolvedTag}) {
    const error = new Error(
        `Knowledge Base export refused: host Chroma at http://${endpoint} is unreachable (${cause.message}).\n` +
        'On the containerized Agent OS plane (where host loopback Chroma is unbound), run the sanctioned containerized export handoff:\n' +
        '  npm run ai:post-release-sync -- --target-repo-root <path-to-neo> --chroma-container <orchestrator-or-kb-server-container>\n' +
        'Or run the explicit two-step export handoff:\n' +
        `  docker exec <container> node ${CONTAINER_SCRIPT} --export-only --export-dir /tmp/kb-release-export --tag ${resolvedTag}\n` +
        '  docker cp <container>:/tmp/kb-release-export /tmp/kb-release-export\n' +
        '  npm run ai:post-release-sync -- --target-repo-root <path-to-neo> --from-export /tmp/kb-release-export'
    );

    error.code  = 'CHROMA_HOST_UNREACHABLE';
    error.cause = cause;
    return error;
}

/**
 * @summary Exports the default-tenant KB collection locally into `artifactDir`, packs vectors to
 * schema v2, writes `kb-artifact-meta.json`, asserts collection scope, and returns the structured
 * export receipt alongside artifact paths.
 *
 * Shared by direct host-loopback uploads and in-container `--export-only` staging so both paths
 * enforce the identical export, tenant-scope, packing, and completeness invariants.
 *
 * @param {Object} options
 * @param {String} options.artifactDir         Empty target directory for the exact 3 release files.
 * @param {String} options.resolvedTag         Target release version/tag.
 * @param {Object} options.databaseService     KB database SDK seam.
 * @param {Object} options.lifecycleService    KB lifecycle SDK seam.
 * @param {Object} options.embeddingConfig     Config exposing `embeddingProvider` + `vectorDimension`.
 * @param {Object} options.knowledgeBaseConfig Config exposing `collectionName` + tenant defaults.
 * @param {String|null} [options.chromaEndpoint=null] Optional endpoint label for diagnostics (tests).
 * @param {Boolean} [options.wrapUnreachableHint=false] Wrap Chroma connection failures with container handoff guidance.
 * @param {Object} options.logger              Log sink.
 * @returns {Promise<{jsonlPath: String, metaPath: String, vectorsPath: String, meta: Object, receipt: Object, recordCount: Number, embeddingProvider: String, dimension: Number}>}
 * @private
 */
async function stageLocalCollectionExport({
    artifactDir,
    resolvedTag,
    databaseService,
    lifecycleService,
    embeddingConfig,
    knowledgeBaseConfig,
    chromaEndpoint      = null,
    wrapUnreachableHint = false,
    logger
}) {
    const collectionName    = knowledgeBaseConfig.collectionName,
          embeddingProvider = embeddingConfig.embeddingProvider,
          dimension         = embeddingConfig.vectorDimension,
          expectedTenantId  = resolveTenantIsolationConfig(knowledgeBaseConfig).defaultTenantId;

    await lifecycleService.ready();
    logger.log(`📤 Exporting collection '${collectionName}' to JSONL...`);

    let exportResult;

    try {
        exportResult = await databaseService.manageDatabaseBackup({
            action           : 'export',
            backupPath       : artifactDir,
            defaultTenantOnly: true
        });
    } catch (error) {
        if (wrapUnreachableHint && isChromaUnreachableError(error)) {
            const endpoint = chromaEndpoint ?? `${AiConfig.engines.chroma.host}:${AiConfig.engines.chroma.port}`;

            throw createUnreachableChromaError({cause: error, endpoint, resolvedTag});
        }

        throw error;
    }

    if (exportResult?.status !== undefined && exportResult.status !== 'complete') {
        throw new Error(
            `Knowledge Base export did not complete cleanly (status=${exportResult.status}, ` +
            `reason=${exportResult.reason ?? 'unknown'}). Refusing to ship an incomplete or degraded release artifact.`
        );
    }

    const stagedJsonl = (await fs.readdir(artifactDir))
        .filter(name => name.startsWith(KB_BACKUP_FILE_PREFIX) && name.endsWith('.jsonl'));

    if (stagedJsonl.length !== 1) {
        throw new Error(
            `Expected exactly one '${KB_BACKUP_FILE_PREFIX}*.jsonl' export in the staging dir, found ${stagedJsonl.length}. ` +
            `Refusing to build an ambiguous artifact.`
        );
    }

    const jsonlPath   = path.join(artifactDir, stagedJsonl[0]),
          recordCount = await countJsonlRecords(jsonlPath);

    if (recordCount === 0) {
        throw new Error(`Knowledge Base collection '${collectionName}' exported 0 records. Run 'npm run ai:sync-kb' before releasing.`);
    }

    if (exportResult?.count !== undefined && exportResult.count !== recordCount) {
        throw new Error(
            `Knowledge Base export reported ${exportResult.count} record(s), but staged JSONL holds ${recordCount}. ` +
            'Refusing to ship a mismatched export.'
        );
    }

    if (exportResult?.expected !== undefined && exportResult.expected !== recordCount) {
        throw new Error(
            `Knowledge Base export expected ${exportResult.expected} record(s), but staged JSONL holds ${recordCount}. ` +
            'Refusing to ship an incomplete export.'
        );
    }

    if (exportResult?.scope?.tenantId !== undefined && exportResult.scope.tenantId !== expectedTenantId) {
        throw new Error(
            `Knowledge Base export reported tenant scope '${exportResult.scope.tenantId}', expected '${expectedTenantId}'. ` +
            'Refusing to ship a mismatched tenant scope.'
        );
    }

    // Resolved independently of the export, so an export that lost its scope still cannot ship.
    const tenantScope = await assertTenantScopedRows({
        artifactDir,
        tenantId: expectedTenantId
    });
    logger.log(`✅ Every staged row belongs to tenant '${tenantScope.tenantId}' (${tenantScope.pairs.length} repository slug(s)).`);

    logger.log('🗜️  Packing embeddings into the fp16 sidecar (schema v2)...');
    const packed = await packArtifactToV2({artifactDir, jsonlPath, dimension});
    logger.log(`✅ Packed ${packed.recordCount} × ${packed.dimension} vectors into ${(packed.vectorBytes / 1048576).toFixed(1)} MB.`);

    const createdAt   = new Date().toISOString(),
          metaPath    = path.join(artifactDir, ARTIFACT_META_FILENAME),
          vectorsPath = path.join(artifactDir, ARTIFACT_VECTORS_FILENAME),
          meta        = {
              artifactVersion: ARTIFACT_SCHEMA_VERSION,
              collection     : collectionName,
              embeddingProvider,
              dimension,
              recordCount,
              vectorEncoding : 'fp16',
              vectorDigest   : packed.vectorDigest,
              // Stamped, not assumed: `Float16Array` writes in the agent's native order and Node ships a
              // big-endian build, so the consumer must be told what order it is reading.
              byteOrder  : packed.byteOrder,
              neoVersion : resolvedTag,
              tenantScope: {tenantId: tenantScope.tenantId, pairs: tenantScope.pairs},
              createdAt
          };

    await fs.writeJson(metaPath, meta, {spaces: 2});

    // Defense-in-depth: prove the staged artifact is collection-scoped (no MC, no sqlite/).
    await assertCollectionScopedArtifact({artifactDir});
    logger.log(`✅ Artifact is collection-scoped: ${recordCount} '${collectionName}' chunks, no Memory Core collections, no sqlite/.`);

    const receipt = buildExportReceipt({
        tagName      : resolvedTag,
        collection   : collectionName,
        embeddingProvider,
        dimension,
        recordCount,
        expectedCount: exportResult?.expected ?? recordCount,
        collectionId : exportResult?.collectionId ?? null,
        vectorDigest : packed.vectorDigest,
        byteOrder    : packed.byteOrder,
        tenantScope,
        jsonlFilename: stagedJsonl[0],
        status       : exportResult?.status ?? 'complete',
        reason       : exportResult?.reason ?? null,
        createdAt
    });

    return {
        jsonlPath,
        metaPath,
        vectorsPath,
        meta,
        receipt,
        recordCount,
        embeddingProvider,
        dimension
    };
}

/**
 * @summary Stages a verified 3-file v2 Knowledge Base export plus structured receipt into
 * `exportDir` without zipping or contacting GitHub — the container-side half of the split boundary.
 *
 * Refuses non-empty target directories and missing/placeholder (`0.0.0`) tags so the handoff
 * directory is always clean and explicitly version-bound. Writes `kb-export-receipt.json` LAST so
 * an interrupted export cannot present as complete.
 *
 * @param {Object} options
 * @param {String} options.exportDir             Empty or absent destination directory.
 * @param {String} [options.tagName]             Explicit Engine release tag (required; `0.0.0` refused).
 * @param {Object} [options.databaseService]     KB database SDK seam (tests).
 * @param {Object} [options.lifecycleService]    KB lifecycle SDK seam (tests).
 * @param {Object} [options.embeddingConfig]     Tier-1 AI config seam.
 * @param {Object} [options.knowledgeBaseConfig] KB server config seam.
 * @param {Object} [options.logger=console]      Log sink.
 * @returns {Promise<{tagName: String, exportDir: String, artifactDir: String, receiptPath: String, receipt: Object, recordCount: Number, embeddingProvider: String, dimension: Number}>}
 */
export async function exportKnowledgeBaseArtifact({
    exportDir,
    tagName,
    databaseService     = KB_DatabaseService,
    lifecycleService    = KB_LifecycleService,
    embeddingConfig     = AiConfig,
    knowledgeBaseConfig = kbConfig,
    logger              = console
} = {}) {
    if (typeof exportDir !== 'string' || !exportDir.trim()) {
        throw new Error("'--export-only' requires a non-empty '--export-dir <directory>'.");
    }

    const resolvedTag = tagName ?? process.env.npm_package_version;

    if (typeof resolvedTag !== 'string' || !resolvedTag.trim() || resolvedTag === '0.0.0') {
        throw new Error(
            "Knowledge Base '--export-only' requires an explicit '--tag <version>' " +
            '(the container image carries Brain version 0.0.0, not the Engine release tag).'
        );
    }

    const resolvedExportDir = path.resolve(exportDir),
          existedBefore     = await fs.pathExists(resolvedExportDir);

    if (existedBefore) {
        const stat = await fs.lstat(resolvedExportDir);

        if (!stat.isDirectory()) {
            throw new Error(`Export target '${resolvedExportDir}' exists and is not a regular directory.`);
        }

        const existingEntries = await fs.readdir(resolvedExportDir);

        if (existingEntries.length > 0) {
            throw new Error(
                `Export directory '${resolvedExportDir}' is not empty (${existingEntries.length} entr(ies)). ` +
                'Pass a fresh or empty directory so stale files cannot mix into a release export.'
            );
        }
    }

    const artifactDir = path.join(resolvedExportDir, EXPORT_ARTIFACT_SUBDIR),
          receiptPath = path.join(resolvedExportDir, EXPORT_RECEIPT_FILENAME);

    await fs.ensureDir(artifactDir);

    try {
        const staged = await stageLocalCollectionExport({
            artifactDir,
            resolvedTag,
            databaseService,
            lifecycleService,
            embeddingConfig,
            knowledgeBaseConfig,
            logger
        });

        // Write the receipt LAST so an interrupted export never produces a complete handoff.
        await fs.writeJson(receiptPath, staged.receipt, {spaces: 2});
        logger.log(`✅ Export handoff staged at ${resolvedExportDir} (${staged.recordCount} records).`);

        return {
            tagName          : resolvedTag,
            exportDir        : resolvedExportDir,
            artifactDir,
            receiptPath,
            receipt          : staged.receipt,
            recordCount      : staged.recordCount,
            embeddingProvider: staged.embeddingProvider,
            dimension        : staged.dimension
        };
    } catch (error) {
        await fs.remove(artifactDir);
        await fs.remove(receiptPath);
        if (!existedBefore) {
            await fs.remove(resolvedExportDir);
        }
        throw error;
    }
}

/**
 * @summary Runs `--export-only` inside a verified running Docker container via `docker exec` and
 * copies the staged handoff directory to the host via `docker cp`, cleaning the container temp dir
 * in `finally`.
 *
 * Uses argv arrays exclusively (`execFile`, never shell strings) and validates the container target
 * before invoking Docker.
 *
 * @param {Object}   options
 * @param {String}   options.chromaContainer Validated Docker container name or ID.
 * @param {String}   options.resolvedTag     Target Engine release tag/version.
 * @param {String}   options.hostExportDir   Absent destination directory on the host.
 * @param {Function} options.runDocker       Async `(args[]) => Promise<{stdout, stderr}>` seam.
 * @param {Object}   options.logger          Log sink.
 * @returns {Promise<String>} The populated `hostExportDir`.
 * @private
 */
async function exportFromContainer({chromaContainer, resolvedTag, hostExportDir, runDocker, logger}) {
    const containerName = assertValidContainerName(chromaContainer);

    let inspectResult;

    try {
        inspectResult = await runDocker(['inspect', '--format', '{{.State.Running}}', containerName]);
    } catch (error) {
        const detail = String(error?.stderr || error?.message || '').trim(),
              err    = new Error(
                  `Containerized Knowledge Base export refused: Docker container '${containerName}' ` +
                  `could not be inspected (${detail || 'docker inspect failed'}). ` +
                  'Ensure Docker is running and pass a running orchestrator or kb-server container via --chroma-container.'
              );

        err.code  = 'CHROMA_CONTAINER_UNAVAILABLE';
        err.cause = error;
        throw err;
    }

    if (String(inspectResult?.stdout ?? '').trim() !== 'true') {
        const err = new Error(
            `Containerized Knowledge Base export refused: Docker container '${containerName}' is not running ` +
            `(State.Running=${JSON.stringify(String(inspectResult?.stdout ?? '').trim())}). ` +
            'Start the Agent OS container plane before running post-release sync.'
        );

        err.code = 'CHROMA_CONTAINER_UNAVAILABLE';
        throw err;
    }

    const containerExportDir = `/tmp/neo-kb-release-export-${process.pid}-${Date.now()}`;

    try {
        logger.log(`🐳 Staging Knowledge Base export inside container '${containerName}'...`);

        try {
            await runDocker([
                'exec', containerName,
                'node', CONTAINER_SCRIPT,
                '--export-only',
                '--export-dir', containerExportDir,
                '--tag', resolvedTag
            ]);
        } catch (error) {
            const detail = String(error?.stderr || error?.stdout || error?.message || '').trim(),
                  err    = new Error(
                      `Containerized Knowledge Base export failed inside container '${containerName}' ` +
                      `(${detail || 'docker exec exited non-zero'}).`
                  );

            err.code  = 'CONTAINER_EXPORT_FAILED';
            err.cause = error;
            throw err;
        }

        logger.log(`📥 Copying staged Knowledge Base export from '${containerName}:${containerExportDir}' to host...`);

        try {
            await runDocker(['cp', `${containerName}:${containerExportDir}`, hostExportDir]);
        } catch (error) {
            const detail = String(error?.stderr || error?.message || '').trim(),
                  err    = new Error(
                      `Failed to copy staged Knowledge Base export from container '${containerName}' ` +
                      `(${detail || 'docker cp failed'}).`
                  );

            err.code  = 'CONTAINER_EXPORT_COPY_FAILED';
            err.cause = error;
            throw err;
        }

        return hostExportDir;
    } finally {
        try {
            await runDocker(['exec', containerName, 'rm', '-rf', containerExportDir]);
        } catch (cleanupError) {
            logger.warn?.(
                `⚠️  Could not remove temporary export dir '${containerExportDir}' inside container '${containerName}': ${cleanupError.message}`
            );
        }
    }
}

/**
 * Executes the collection-scoped Knowledge Base upload workflow (or `--export-only` staging).
 *
 * @param {Object}  [options]
 * @param {String}  [options.tagName]            Override the resolved release tag (tests / `--export-only`).
 * @param {Boolean} [options.exportOnly=false]   Stage 3-file v2 export + receipt into `exportDir` without zip/gh.
 * @param {String}  [options.exportDir=null]     Destination directory for `exportOnly` mode.
 * @param {String}  [options.fromExport=null]    Host-side offline handoff directory produced by `--export-only`.
 * @param {String}  [options.chromaContainer=null] Running Docker container name/ID to execute `--export-only` in.
 * @param {Object}  [options.databaseService]    KB database SDK seam (tests).
 * @param {Object}  [options.lifecycleService]   KB lifecycle SDK seam (tests).
 * @param {Object}  [options.embeddingConfig]    Tier-1 AI config seam exposing `embeddingProvider` + `vectorDimension`.
 * @param {Object}  [options.knowledgeBaseConfig] KB server config seam exposing `collectionName` and the
 *                                               tenant-isolation leaves (`defaultTenantId`).
 * @param {String}  [options.chromaEndpoint=null] Optional Chroma host:port label for unreachable-host diagnostics (tests).
 * @param {Function}[options.runGh]              Async `(args[]) => Promise` seam for `gh` invocations (tests).
 * @param {Function}[options.runDocker]          Async `(args[]) => Promise<{stdout, stderr}>` seam for `docker` invocations (tests).
 * @param {Boolean} [options.skipReleaseCheck]   Skip the `gh release view` pre-flight (tests).
 * @param {Boolean} [options.skipUpload]         Stage + assert + meta only; do not invoke `gh release upload` (tests).
 * @param {String}  [options.stageRoot]          Override the staging-dir parent (tests). Defaults to OS tempdir.
 * @param {Object}  [options.logger=console]     Log sink.
 * @returns {Promise<Object>}
 */
export async function uploadKnowledgeBase({
    tagName,
    exportOnly          = false,
    exportDir           = null,
    fromExport          = null,
    chromaContainer     = null,
    databaseService     = KB_DatabaseService,
    lifecycleService    = KB_LifecycleService,
    embeddingConfig     = AiConfig,
    knowledgeBaseConfig = kbConfig,
    chromaEndpoint      = null,
    runGh               = (args) => execFileAsync('gh', args),
    runDocker           = (args) => execFileAsync('docker', args, {maxBuffer: DOCKER_MAX_BUFFER}),
    skipReleaseCheck    = false,
    skipUpload          = false,
    stageRoot           = os.tmpdir(),
    logger              = console
} = {}) {
    const activeModes = [
        exportOnly      ? 'exportOnly' : null,
        fromExport      ? 'fromExport' : null,
        chromaContainer ? 'chromaContainer' : null
    ].filter(Boolean);

    if (activeModes.length > 1) {
        throw new Error(`Conflicting upload modes: ${activeModes.join(' and ')} are mutually exclusive.`);
    }

    if (exportOnly) {
        return exportKnowledgeBaseArtifact({
            exportDir,
            tagName,
            databaseService,
            lifecycleService,
            embeddingConfig,
            knowledgeBaseConfig,
            logger
        });
    }

    if (chromaContainer !== null && chromaContainer !== undefined) {
        assertValidContainerName(chromaContainer);
    }

    const resolvedTag    = tagName ?? await resolveVersion(),
          collectionName = knowledgeBaseConfig.collectionName,
          artifactName   = ARTIFACT_BASENAME,
          stageDir       = path.join(stageRoot, `neo-kb-artifact-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
          artifactDir    = path.dirname(path.resolve(PROJECT_ROOT, artifactName)),
          artifactPath   = path.resolve(PROJECT_ROOT, artifactName);

    await fs.ensureDir(stageDir);

    try {
        // 1. Verify the release tag exists before doing local or container work (fail fast).
        if (!skipReleaseCheck) {
            logger.log(`🔍 Checking for GitHub Release ${resolvedTag}...`);
            try {
                await runGh(['release', 'view', resolvedTag]);
            } catch {
                throw new Error(`Release ${resolvedTag} not found on GitHub. Push the tag or create the draft release first.`);
            }
        }

        let jsonlPath, metaPath, vectorsPath, recordCount, embeddingProvider, dimension, receipt;

        if (chromaContainer || fromExport) {
            const handoffDir = chromaContainer
                ? await exportFromContainer({
                    chromaContainer,
                    resolvedTag,
                    hostExportDir: path.join(stageDir, 'container-export'),
                    runDocker,
                    logger
                })
                : path.resolve(fromExport);

            logger.log(`🔐 Verifying staged export handoff at ${handoffDir}...`);
            const verified = await verifyStagedExportHandoff({
                exportDir         : handoffDir,
                expectedTag       : resolvedTag,
                expectedCollection: collectionName,
                expectedTenantId  : resolveTenantIsolationConfig(knowledgeBaseConfig).defaultTenantId,
                scratchParentDir  : stageDir
            });

            ({jsonlPath, metaPath, vectorsPath, receipt} = verified);
            recordCount       = verified.receipt.recordCount;
            embeddingProvider = verified.meta.embeddingProvider;
            dimension         = verified.meta.dimension;

            logger.log(
                `✅ Handoff verified on host: ${recordCount} '${collectionName}' chunks ` +
                `(tenant '${verified.tenantScope.tenantId}', scratch v2 rehydration clean).`
            );
        } else {
            const staged = await stageLocalCollectionExport({
                artifactDir        : stageDir,
                resolvedTag,
                databaseService,
                lifecycleService,
                embeddingConfig,
                knowledgeBaseConfig,
                chromaEndpoint,
                wrapUnreachableHint: true,
                logger
            });

            ({jsonlPath, metaPath, vectorsPath, recordCount, embeddingProvider, dimension, receipt} = staged);
        }

        // Zip the exact 3 validated files (flat) into the canonical artifact, then upload.
        await fs.ensureDir(artifactDir);
        await fs.remove(artifactPath);
        logger.log(`📦 Packaging ${artifactName}...`);
        // `-j` flattens — the zip holds the JSONL + meta + fp16 sidecar at its root, never a `.neo-ai-data` tree.
        await execFileAsync('zip', ['-j', '-q', artifactPath, jsonlPath, metaPath, vectorsPath]);

        const stats = await fs.stat(artifactPath);
        logger.log(`✅ Packaged: ${artifactName} (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);

        if (!skipUpload) {
            logger.log(`⬆️  Uploading to GitHub Release ${resolvedTag}...`);
            await runGh(['release', 'upload', resolvedTag, artifactPath, '--clobber']);
            logger.log(`✅ Upload complete: https://github.com/neomjs/neo/releases/download/${resolvedTag}/${artifactName}`);
        }

        return {tagName: resolvedTag, artifactName, recordCount, embeddingProvider, dimension, artifactPath, receipt};
    } finally {
        await fs.remove(stageDir);
        if (!skipUpload && await fs.pathExists(artifactPath)) {
            await fs.remove(artifactPath);
            logger.log(`🧹 Cleaned up ${artifactName}`);
        }
    }
}

if (isEntryModule(import.meta.url)) {
    Promise.resolve()
        .then(() => uploadKnowledgeBase(parseUploadArgs(process.argv.slice(2))))
        .then(() => process.exit(0))
        .catch(error => {
            console.error('❌ Knowledge Base upload failed:', error.message);
            process.exit(1);
        });
}
