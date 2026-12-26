import aiConfig from '../../../mcp/server/github-workflow/config.mjs';
import Base     from 'neo.mjs/src/core/Base.mjs';
import fs       from 'fs/promises';
import path     from 'path';

/**
 * @summary Manages loading, saving, and pruning of the .sync-metadata.json file.
 *
 * This service handles the persistence of the synchronization state.
 * It ensures that the metadata file is properly loaded on startup and saved after sync operations.
 * Crucially, it "prunes" the metadata before saving to ensure only essential change-detection
 * fields (like `contentHash` and `updatedAt`) are stored, keeping the file size manageable.
 *
 * @class Neo.ai.services.github-workflow.sync.MetadataManager
 * @extends Neo.core.Base
 * @singleton
 */
class MetadataManager extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.github-workflow.sync.MetadataManager'
         * @protected
         */
        className: 'Neo.ai.services.github-workflow.sync.MetadataManager',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Returns a clone of metadata without root-level telemetry timestamps.
     * @param {object} metadata The pruned metadata object.
     * @returns {object} The comparable metadata payload.
     * @private
     */
    #withoutRootTelemetryTimestamps(metadata) {
        const clone = structuredClone(metadata);

        delete clone.lastSync;
        delete clone.releasesLastFetched;

        return clone;
    }

    /**
     * @summary Detects when saving would only update root-level telemetry timestamps.
     * @param {object} existingMetadata The currently persisted metadata.
     * @param {object} nextMetadata The next pruned metadata payload.
     * @returns {boolean}
     * @private
     */
    #onlyRootTelemetryTimestampsChanged(existingMetadata, nextMetadata) {
        return JSON.stringify(this.#withoutRootTelemetryTimestamps(existingMetadata)) ===
            JSON.stringify(this.#withoutRootTelemetryTimestamps(nextMetadata)) &&
            JSON.stringify(existingMetadata) !== JSON.stringify(nextMetadata);
    }

    /**
     * @summary Checks whether a candidate path sits strictly inside a parent directory.
     * @param {String} parentDir
     * @param {String} candidatePath
     * @returns {Boolean}
     * @private
     */
    #isWithinDir(parentDir, candidatePath) {
        if (!parentDir || !candidatePath) return false;

        const relative = path.relative(path.resolve(parentDir), path.resolve(candidatePath));

        return !path.isAbsolute(relative) && relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`);
    }

    /**
     * @summary Aligns existing active-tier metadata paths with final on-disk placements from the
     * active-chunk ordinal pass.
     *
     * Updates only existing rows whose current `path` resolves inside this origin's active directory
     * for the given facet and outside `archiveRoot`. Missing rows, pathless rows, sealed archive rows,
     * and foreign-origin rows remain untouched, as do all non-path fields.
     *
     * @param {Object} metadata The metadata accumulator.
     * @param {Array<{type: 'issues'|'pulls'|'discussions', placements: Array<{id: Number|String, filePath: String}>}>} [facetPlacements=[]]
     *     Final active placements per facet, including unchanged items so previously displaced rows heal.
     * @returns {{aligned: Number, byType: {issues: Number, pulls: Number, discussions: Number}}}
     */
    alignActivePaths(metadata, facetPlacements = []) {
        const
            issueSyncConfig = aiConfig.issueSync,
            baseRoot        = issueSyncConfig.metadataBaseRoot,
            archiveRoot     = issueSyncConfig.archiveRoot,
            activeDirs      = {
                discussions: issueSyncConfig.discussionsDir,
                issues     : issueSyncConfig.issuesDir,
                pulls      : issueSyncConfig.pullsDir
            },
            byType          = {issues: 0, pulls: 0, discussions: 0};

        let aligned = 0;

        if (!metadata || !baseRoot) {
            return {aligned, byType};
        }

        const resolvedBaseRoot = path.resolve(baseRoot);

        for (const {type, placements = []} of facetPlacements) {
            const
                activeDir = activeDirs[type],
                rows      = metadata[type];

            if (!activeDir || !rows || typeof rows !== 'object') {
                continue;
            }

            for (const {id, filePath} of placements) {
                if (id === undefined || id === null || !filePath) {
                    continue;
                }

                const key = String(id);

                if (!Object.hasOwn(rows, key)) {
                    continue;
                }

                const row = rows[key];

                if (!row || typeof row !== 'object' || typeof row.path !== 'string' || row.path.length === 0) {
                    continue;
                }

                const
                    resolvedCurrent = path.resolve(resolvedBaseRoot, row.path),
                    resolvedTarget  = path.resolve(resolvedBaseRoot, filePath);

                if (!this.#isWithinDir(activeDir, resolvedCurrent) ||
                    !this.#isWithinDir(activeDir, resolvedTarget)  ||
                    (archiveRoot && this.#isWithinDir(archiveRoot, resolvedCurrent)) ||
                    (archiveRoot && this.#isWithinDir(archiveRoot, resolvedTarget))
                ) {
                    continue;
                }

                const nextPath = path.relative(resolvedBaseRoot, resolvedTarget);

                if (row.path !== nextPath) {
                    row.path = nextPath;
                    byType[type]++;
                    aligned++;
                }
            }
        }

        return {aligned, byType};
    }

    /**
     * @summary Loads the synchronization metadata file from disk, or returns an empty structure when absent.
     * @returns {Promise<object>} The parsed metadata object.
     * @throws {Error} If reading the file fails for reasons other than not existing.
     */
    async load() {
        const issueSyncConfig = aiConfig.issueSync;

        try {
            const data = await fs.readFile(issueSyncConfig.metadataFile, 'utf-8');
            return JSON.parse(data);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return {
                    lastSync   : null,
                    issues     : {},
                    releases   : {},
                    pulls      : {},
                    discussions: {}
                };
            } else {
                throw error;
            }
        }
    }

    /**
     * @summary Prunes and persists synchronization metadata, skipping identical or timestamp-only rewrites.
     * @param {object} metadata The metadata object to serialize and save.
     * @returns {Promise<void>}
     */
    async save(metadata) {
        const issueSyncConfig = aiConfig.issueSync;
        const prunedMetadata  = {
            lastSync           : metadata.lastSync,
            releasesLastFetched: metadata.releasesLastFetched,
            issues             : {},
            releases           : {},
            pulls              : {},
            discussions        : {}
        };

        // Prune issues
        for (const [key, value] of Object.entries(metadata.issues)) {
            prunedMetadata.issues[key] = {
                state      : value.state,
                path       : value.path,
                closedAt   : value.closedAt,
                updatedAt  : value.updatedAt,
                contentHash: value.contentHash,
                // Persist milestone as a string-title, symmetric with IssueSyncer hydration into
                // `{title}` form. Without this, planBuckets falls through to closedAt-based release-date
                // inference and re-classifies unchanged closed issues every sync, emitting persistent
                // ARCHIVE ANOMALY WARN noise.
                //
                // Shape handling: `IssueSyncer.pullFromGitHub` seeds `newMetadata.issues` from existing
                // serialized metadata (already string form), THEN overwrites fetched issues with the
                // object form (`{title: '...'}`). The prune must preserve BOTH paths: string entries
                // (unchanged cached issues) pass through verbatim; object entries (freshly fetched)
                // get `.title` extracted. A naive `value.milestone?.title || null` would prune cached
                // strings back to `null` on every save.
                milestone    : typeof value.milestone === 'string'
                    ? value.milestone
                    : (value.milestone?.title || null),
                // commentsTotal is the count of ISSUE_COMMENT nodes derived from the exhausted
                // timelineItems connection. The metadata value is structurally guaranteed to match
                // the rendered markdown because both are produced from the same timeline.
                commentsTotal: value.commentsTotal
            };
        }

        // Prune releases
        for (const [key, value] of Object.entries(metadata.releases || {})) {
            prunedMetadata.releases[key] = {
                publishedAt: value.publishedAt,
                updatedAt  : value.updatedAt,
                contentHash: value.contentHash
            };
        }

        // Prune pulls — `archiveVersion` is intentionally NOT persisted. Archive-bucket placement is
        // derived fresh each sync from real milestone/release-date logic in PullRequestSyncer#planBuckets;
        // a carried-forward archiveVersion could re-lock a stale bucket into .sync-metadata.json.
        for (const [key, value] of Object.entries(metadata.pulls || {})) {
            prunedMetadata.pulls[key] = {
                state      : value.state,
                path       : value.path,
                closedAt   : value.closedAt,
                mergedAt   : value.mergedAt,
                milestone  : value.milestone,
                updatedAt  : value.updatedAt,
                contentHash: value.contentHash
            };
        }

        // Prune discussions.
        //
        // `updatedAt` drives the discussion delta cutoff, and `nodeId` binds verified provider
        // deletion receipts across runs without inventing IDs for legacy rows that never observed one.
        for (const [key, value] of Object.entries(metadata.discussions || {})) {
            const entry = {
                number     : value.number,
                path       : value.path,
                closed     : value.closed,
                closedAt   : value.closedAt,
                contentHash: value.contentHash,
                updatedAt  : value.updatedAt
            };

            if (typeof value.nodeId === 'string' && value.nodeId.trim()) {
                entry.nodeId = value.nodeId.trim();
            }

            prunedMetadata.discussions[key] = entry;
        }

        const
            dir        = path.dirname(issueSyncConfig.metadataFile),
            serialized = JSON.stringify(prunedMetadata, null, 2);

        await fs.mkdir(dir, { recursive: true });

        try {
            const existingData     = await fs.readFile(issueSyncConfig.metadataFile, 'utf-8');
            const existingMetadata = JSON.parse(existingData);

            if (existingData === serialized || this.#onlyRootTelemetryTimestampsChanged(existingMetadata, prunedMetadata)) {
                return;
            }
        } catch (error) {
            if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
                throw error;
            }
        }

        await fs.writeFile(issueSyncConfig.metadataFile, serialized, 'utf-8');
    }
}

export default Neo.setupClass(MetadataManager);
