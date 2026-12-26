import {execFile}             from 'child_process';
import fs                     from 'fs-extra';
import os                     from 'os';
import path                   from 'path';
import {parseArgs, promisify} from 'node:util';
import {fileURLToPath}        from 'url';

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
    assertCollectionScopedArtifact,
    assertTenantScopedRows,
    assertValidContainerName,
    packArtifactToV2,
    resolveSingleArtifactJsonl,
    verifyStagedArtifact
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
 * (`chroma:8000`) while host loopback `127.0.0.1:8000` stays unbound. The host keeps the Engine
 * checkout, `zip`, and `gh`; the running `orchestrator` container exports the 3 v2 files
 * (`--export-only`), `docker cp` copies them to the host, `verifyStagedArtifact` checks them in
 * place (zero scratch copy), and the host zips and uploads:
 *
 * - Host loopback: `npm run ai:post-release-sync -- --target-repo-root /absolute/path/to/neo`
 * - Docker plane:  `npm run ai:post-release-sync -- --target-repo-root /absolute/path/to/neo --chroma-container neo-local-agent-os-orchestrator-1`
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
 * @summary Parses CLI arguments via strict `node:util` `parseArgs` (`--chroma-container`, or
 * container-side `--export-only --export-dir <dir> --tag <version>`).
 * @param {String[]} [argv=[]] Arguments after the script path.
 * @returns {{exportOnly: Boolean, exportDir: String|null, chromaContainer: String|null, tagName: String|undefined}}
 */
export function parseUploadArgs(argv = []) {
    const {values} = parseArgs({
        args            : argv,
        strict          : true,
        allowPositionals: false,
        options         : {
            'export-only'     : {type: 'boolean', default: false},
            'export-dir'      : {type: 'string'},
            'chroma-container': {type: 'string'},
            tag               : {type: 'string'}
        }
    });

    const exportOnly      = values['export-only'],
          exportDir       = values['export-dir'] ?? null,
          chromaContainer = values['chroma-container'] !== undefined
              ? assertValidContainerName(values['chroma-container'])
              : null,
          tagName         = values.tag;

    if (tagName !== undefined && !SAFE_TAG_PATTERN.test(tagName)) {
        throw new Error(`Invalid release tag ${JSON.stringify(tagName)}: expected /^[0-9A-Za-z._-]+$/.`);
    }

    if (exportOnly && chromaContainer) {
        throw new Error("Conflicting flags: '--export-only' and '--chroma-container' are mutually exclusive.");
    }

    if (exportDir !== null && !exportDir.trim()) {
        throw new Error("Flag '--export-dir' requires a non-empty value.");
    }

    if (exportDir && !exportOnly) {
        throw new Error("'--export-dir' may only be used together with '--export-only'.");
    }

    if (exportOnly && !exportDir) {
        throw new Error("'--export-only' requires '--export-dir <directory>'.");
    }

    return {exportOnly, exportDir, chromaContainer, tagName};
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
 * @returns {Error}
 * @private
 */
function createUnreachableChromaError({cause, endpoint}) {
    const error = new Error(
        `Knowledge Base export refused: host Chroma at http://${endpoint} is unreachable (${cause.message}).\n` +
        'On the containerized Agent OS plane (where host loopback Chroma is unbound), pass the running orchestrator container:\n' +
        '  npm run ai:post-release-sync -- --target-repo-root <path-to-neo> --chroma-container neo-local-agent-os-orchestrator-1'
    );

    error.code  = 'CHROMA_HOST_UNREACHABLE';
    error.cause = cause;
    return error;
}

/**
 * @summary Exports the default-tenant KB collection into `artifactDir`, packs vectors to v2,
 * writes `kb-artifact-meta.json` last, and asserts collection scope.
 * @param {Object} options
 * @returns {Promise<{jsonlPath: String, metaPath: String, vectorsPath: String, meta: Object, recordCount: Number, embeddingProvider: String, dimension: Number}>}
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

            throw createUnreachableChromaError({cause: error, endpoint});
        }

        throw error;
    }

    if (exportResult?.status !== undefined && exportResult.status !== 'complete') {
        throw new Error(
            `Knowledge Base export did not complete cleanly (status=${exportResult.status}, ` +
            `reason=${exportResult.reason ?? 'unknown'}, count=${exportResult.count ?? 'n/a'}, ` +
            `expected=${exportResult.expected ?? 'n/a'}). Refusing to ship an incomplete or degraded release artifact ` +
            '(if a Knowledge Base sync ran concurrently, re-run the command).'
        );
    }

    const jsonlPath   = await resolveSingleArtifactJsonl({artifactDir}),
          recordCount = await countJsonlRecords(jsonlPath);

    if (recordCount === 0) {
        throw new Error(`Knowledge Base collection '${collectionName}' exported 0 records. Run 'npm run ai:sync-kb' before releasing.`);
    }

    if (exportResult?.count !== undefined && exportResult.count !== recordCount) {
        throw new Error(
            `Knowledge Base export reported ${exportResult.count} record(s), but staged JSONL holds ${recordCount}. ` +
            'Refusing to ship a mismatched export (re-run if a Knowledge Base sync ran concurrently).'
        );
    }

    if (exportResult?.expected !== undefined && exportResult.expected !== recordCount) {
        throw new Error(
            `Knowledge Base export expected ${exportResult.expected} record(s), but staged JSONL holds ${recordCount}. ` +
            'Refusing to ship an incomplete export (re-run if a Knowledge Base sync ran concurrently).'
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

    // Write metadata LAST so an interrupted export never presents a complete 3-file directory.
    await fs.writeJson(metaPath, meta, {spaces: 2});

    // Defense-in-depth: prove the staged artifact is collection-scoped (no MC, no sqlite/).
    await assertCollectionScopedArtifact({artifactDir});
    logger.log(`✅ Artifact is collection-scoped: ${recordCount} '${collectionName}' chunks, no Memory Core collections, no sqlite/.`);

    return {
        jsonlPath,
        metaPath,
        vectorsPath,
        meta,
        recordCount,
        embeddingProvider,
        dimension
    };
}

/**
 * @summary Stages the 3-file v2 Knowledge Base artifact directly into `exportDir` without zipping
 * or calling GitHub — the container-side half of the split boundary.
 * @param {Object} options
 * @param {String} options.exportDir Empty or absent destination directory.
 * @param {String} [options.tagName] Explicit Engine release tag (`0.0.0` refused).
 * @returns {Promise<Object>}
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

    await fs.ensureDir(resolvedExportDir);

    try {
        const staged = await stageLocalCollectionExport({
            artifactDir: resolvedExportDir,
            resolvedTag,
            databaseService,
            lifecycleService,
            embeddingConfig,
            knowledgeBaseConfig,
            logger
        });

        logger.log(`✅ Export staged at ${resolvedExportDir} (${staged.recordCount} records).`);

        return {
            tagName          : resolvedTag,
            exportDir        : resolvedExportDir,
            jsonlPath        : staged.jsonlPath,
            metaPath         : staged.metaPath,
            vectorsPath      : staged.vectorsPath,
            meta             : staged.meta,
            recordCount      : staged.recordCount,
            embeddingProvider: staged.embeddingProvider,
            dimension        : staged.dimension
        };
    } catch (error) {
        if (existedBefore) {
            await fs.emptyDir(resolvedExportDir);
        } else {
            await fs.remove(resolvedExportDir);
        }
        throw error;
    }
}

/**
 * @summary Runs `--export-only` inside the `orchestrator` container via `docker exec`, copies the
 * 3-file directory to `hostExportDir` via `docker cp`, and cleans the container temp dir in `finally`.
 * @param {Object} options
 * @returns {Promise<String>} Populated `hostExportDir`.
 * @private
 */
async function exportFromContainer({chromaContainer, resolvedTag, hostExportDir, runDocker, logger}) {
    const containerName      = assertValidContainerName(chromaContainer),
          containerExportDir = `/tmp/neo-kb-release-export-${process.pid}-${Date.now()}`;

    const runStep = async (args, code, label, fallback) => {
        try {
            await runDocker(args);
        } catch (error) {
            const detail = String(error?.stderr || error?.stdout || error?.message || '').trim(),
                  err    = new Error(`${label} (${detail || fallback}).`);

            err.code  = code;
            err.cause = error;
            throw err;
        }
    };

    try {
        logger.log(`🐳 Staging Knowledge Base export inside container '${containerName}'...`);
        await runStep(
            ['exec', containerName, 'node', CONTAINER_SCRIPT, '--export-only', '--export-dir', containerExportDir, '--tag', resolvedTag],
            'CONTAINER_EXPORT_FAILED',
            `Containerized Knowledge Base export failed inside container '${containerName}'`,
            'docker exec exited non-zero'
        );

        logger.log(`📥 Copying staged Knowledge Base export from '${containerName}:${containerExportDir}' to host...`);
        await runStep(
            ['cp', `${containerName}:${containerExportDir}`, hostExportDir],
            'CONTAINER_EXPORT_COPY_FAILED',
            `Failed to copy staged Knowledge Base export from container '${containerName}'`,
            'docker cp failed'
        );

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
 * @param {Boolean} [options.exportOnly=false]   Stage 3-file v2 artifact into `exportDir` without zip/gh.
 * @param {String}  [options.exportDir=null]     Destination directory for `exportOnly` mode.
 * @param {String}  [options.chromaContainer=null] Running Docker `orchestrator` container name/ID.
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
    if (exportOnly && chromaContainer) {
        throw new Error('Conflicting upload modes: exportOnly and chromaContainer are mutually exclusive.');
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

        let jsonlPath, metaPath, vectorsPath, recordCount, embeddingProvider, dimension;

        if (chromaContainer) {
            const handoffDir = await exportFromContainer({
                chromaContainer,
                resolvedTag,
                hostExportDir: path.join(stageDir, 'container-export'),
                runDocker,
                logger
            });

            logger.log(`🔐 Verifying copied 3-file export at ${handoffDir}...`);
            const verified = await verifyStagedArtifact({
                artifactDir       : handoffDir,
                expectedTag       : resolvedTag,
                expectedCollection: collectionName,
                expectedTenantId  : resolveTenantIsolationConfig(knowledgeBaseConfig).defaultTenantId
            });

            ({jsonlPath, metaPath, vectorsPath, recordCount} = verified);
            embeddingProvider = verified.meta.embeddingProvider;
            dimension         = verified.meta.dimension;

            logger.log(
                `✅ Export verified on host in place: ${recordCount} '${collectionName}' chunks ` +
                `(tenant '${verified.tenantScope.tenantId}').`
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

            ({jsonlPath, metaPath, vectorsPath, recordCount, embeddingProvider, dimension} = staged);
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

        return {tagName: resolvedTag, artifactName, recordCount, embeddingProvider, dimension, artifactPath};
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
