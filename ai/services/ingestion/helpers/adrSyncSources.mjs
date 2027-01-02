import fs                       from 'fs';
import path                     from 'path';
import {KNOWN_CUT_REPOSITORIES} from '../../shared/adrIdentityCodec.mjs';

/**
 * @module ai/services/ingestion/helpers/adrSyncSources
 * @summary Resolves explicit repository-qualified ADR sync sources for the Brain checkout and its
 * installed Engine package (`node_modules/neo.mjs`) when present on disk.
 */

const
    BRAIN_REPO            = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain'),
    ENGINE_REPO           = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo'),
    DEFAULT_DECISIONS_DIR = 'learn/agentos/decisions';

/**
 * @summary Builds explicit repository-qualified `sources` specs for `AdrIngestor.syncAdrsToGraph`.
 *
 * Uses `KNOWN_CUT_REPOSITORIES` bindings for both `neomjs/neo-agent-brain` (Brain root) and
 * `neomjs/neo` (`<brainRoot>/node_modules/neo.mjs`, when present on disk) so ADRs from both
 * repositories persist canonical `adr:github.com:<repoId>:<namespace>:<num>` keys with non-null
 * `sourceTuple.repositoryId` and zero collision across shared decision numbers. Missing directories
 * are skipped gracefully so isolated fixtures without `node_modules/neo.mjs` sync cleanly.
 *
 * @param {Object} [options={}]
 * @param {String} options.brainRoot Absolute Brain repository root.
 * @param {String} [options.engineRoot] Explicit Engine root override; defaults to `<brainRoot>/node_modules/neo.mjs`.
 * @param {String} [options.decisionsDir='learn/agentos/decisions'] Relative ADR decisions directory.
 * @param {Function} [options.existsSync=fs.existsSync] Filesystem presence check (injectable for tests).
 * @returns {Array<{decisionsDir: String, sourceRoot: String, repository: Object}>}
 */
export function buildCoreAdrSyncSources({
    brainRoot,
    engineRoot,
    decisionsDir = DEFAULT_DECISIONS_DIR,
    existsSync   = fs.existsSync
} = {}) {
    if (typeof brainRoot !== 'string' || !brainRoot.trim()) {
        return [];
    }

    const
        resolvedBrainRoot  = path.resolve(brainRoot),
        resolvedEngineRoot = engineRoot
            ? path.resolve(engineRoot)
            : path.join(resolvedBrainRoot, 'node_modules', 'neo.mjs'),
        candidates         = [
            {decisionsDir, sourceRoot: resolvedBrainRoot,  repository: BRAIN_REPO},
            {decisionsDir, sourceRoot: resolvedEngineRoot, repository: ENGINE_REPO}
        ];

    return candidates.filter(spec =>
        Boolean(spec.repository) && existsSync(path.resolve(spec.sourceRoot, spec.decisionsDir))
    );
}
