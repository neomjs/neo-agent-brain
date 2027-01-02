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

/**
 * @summary Classifies an `AdrIngestor.syncAdrsToGraph` outcome into a bounded REM phase status,
 * optional warning message, and per-repository audit details for `RemDigestion.finishPhase`.
 *
 * Never marks missing/empty ADR sources `'completed'` (returns `'skipped'` with
 * `reason: 'no-adr-sources'`), and never silently drops refused or failed ADRs into `'completed'`
 * (returns `'failed'` with per-repository counts and bounded failure samples).
 *
 * @param {Object|null|undefined} syncResult Return payload from `AdrIngestor.syncAdrsToGraph`.
 * @param {Array<Object>} [sources=[]] Resolved ADR source specs passed to `syncAdrsToGraph`.
 * @returns {{phaseStatus: ('completed'|'skipped'|'failed'), warningMessage: String|null, details: Object}}
 */
export function summarizeAdrIngestPhaseOutcome(syncResult, sources = []) {
    if (!Array.isArray(sources) || sources.length === 0) {
        return {
            phaseStatus   : 'skipped',
            warningMessage: '[RemDigestion] No ADR sources available; skipping adrIngest phase (reason: no-adr-sources).',
            details       : {
                reason       : 'no-adr-sources',
                reasonCode   : 'no-adr-sources',
                processed    : 0,
                admitted     : 0,
                upserted     : 0,
                skipped      : 0,
                refused      : 0,
                failed       : 0,
                errorCount   : 0,
                perRepository: {}
            }
        };
    }

    const
        stats         = syncResult && typeof syncResult === 'object' ? syncResult : {},
        refusedList   = Array.isArray(stats.refused) ? stats.refused : [],
        errorsList    = Array.isArray(stats.errors) ? stats.errors : [],
        rawPerRepo    = stats.perRepository && typeof stats.perRepository === 'object' ? stats.perRepository : null,
        perRepository = {};

    if (rawPerRepo) {
        for (const [repoKey, entry] of Object.entries(rawPerRepo)) {
            const
                upserted = Number(entry?.upserted || 0),
                skipped  = Number(entry?.skipped || 0);
            perRepository[repoKey] = {
                namespace   : entry?.namespace ?? (repoKey === 'legacy' ? null : repoKey),
                repositoryId: entry?.repositoryId ?? null,
                processed   : Number(entry?.processed || 0),
                admitted    : Number(entry?.admitted ?? (upserted + skipped)),
                upserted,
                skipped,
                refused     : Number(entry?.refused || 0),
                failed      : Number(entry?.failed || 0)
            };
        }

        for (const spec of sources) {
            const ns = spec?.repository?.namespace;
            if (ns && !perRepository[ns]) {
                perRepository[ns] = {
                    namespace   : ns,
                    repositoryId: spec.repository.repositoryId || null,
                    processed   : 0,
                    admitted    : 0,
                    upserted    : 0,
                    skipped     : 0,
                    refused     : 0,
                    failed      : 0
                };
            }
        }
    } else if (sources.length === 1 && sources[0]?.repository?.namespace) {
        const
            repo     = sources[0].repository,
            upserted = Number(stats.adrsUpserted || 0),
            skipped  = Number(stats.adrsSkipped || 0),
            refused  = refusedList.length,
            failed   = Math.max(0, errorsList.length - refused);
        perRepository[repo.namespace] = {
            namespace   : repo.namespace,
            repositoryId: repo.repositoryId || null,
            processed   : Number(stats.adrsProcessed || 0),
            admitted    : upserted + skipped,
            upserted,
            skipped,
            refused,
            failed
        };
    }

    const
        repoValues         = Object.values(perRepository),
        upserted           = stats.adrsUpserted !== undefined
            ? Number(stats.adrsUpserted || 0)
            : repoValues.reduce((sum, r) => sum + r.upserted, 0),
        skipped            = stats.adrsSkipped !== undefined
            ? Number(stats.adrsSkipped || 0)
            : repoValues.reduce((sum, r) => sum + r.skipped, 0),
        processed          = stats.adrsProcessed !== undefined
            ? Number(stats.adrsProcessed || 0)
            : repoValues.reduce((sum, r) => sum + r.processed, 0),
        admitted           = upserted + skipped,
        repoRefusedSum     = repoValues.reduce((sum, r) => sum + r.refused, 0),
        repoFailedSum      = repoValues.reduce((sum, r) => sum + r.failed, 0),
        refused            = Math.max(refusedList.length, repoRefusedSum),
        unattributedErrors = Math.max(0, errorsList.length - refused - repoFailedSum),
        failed             = repoFailedSum + unattributedErrors,
        errorCount         = Math.max(errorsList.length, refused + failed),
        hasOutcomeError    = refused > 0 || failed > 0;

    if (hasOutcomeError) {
        const
            repoSummary = Object.entries(perRepository)
                .map(([ns, counts]) => `${ns}: admitted=${counts.admitted}, refused=${counts.refused}, failed=${counts.failed}`)
                .join('; '),
            boundedRefused = refusedList.slice(0, 5).map(item => ({
                file        : item?.file ?? null,
                canonicalKey: item?.canonicalKey ?? null,
                namespace   : item?.namespace ?? null,
                code        : item?.code ?? null,
                message     : String(item?.message || item).slice(0, 240)
            })),
            boundedErrors = errorsList.slice(0, 5).map(err => String(err).slice(0, 240));

        return {
            phaseStatus   : 'failed',
            warningMessage: `[RemDigestion] ADR graph sync reported refusals/failures `
                + `(admitted=${admitted}, refused=${refused}, failed=${failed}`
                + `${repoSummary ? `; ${repoSummary}` : ''}).`,
            details: {
                processed,
                admitted,
                upserted,
                skipped,
                refused,
                failed,
                errorCount,
                perRepository,
                ...(boundedRefused.length > 0 ? {refusedSamples: boundedRefused} : {}),
                ...(boundedErrors.length > 0 ? {errors: boundedErrors} : {})
            }
        };
    }

    return {
        phaseStatus   : 'completed',
        warningMessage: null,
        details       : {
            processed,
            admitted,
            upserted,
            skipped,
            refused: 0,
            failed : 0,
            errorCount: 0,
            perRepository
        }
    };
}
