import fs                       from 'fs';
import path                     from 'path';
import {KNOWN_CUT_REPOSITORIES} from '../../shared/adrIdentityCodec.mjs';

/**
 * @module ai/services/ingestion/helpers/adrSyncSources
 * @summary Resolves explicit repository-qualified ADR sync sources for the Brain checkout and its
 * installed Engine package (`node_modules/neo.mjs`) and classifies REM `adrIngest` phase outcomes.
 */

const
    BRAIN_REPO            = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain'),
    ENGINE_REPO           = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo'),
    DEFAULT_DECISIONS_DIR = 'learn/agentos/decisions';

/**
 * @summary Builds explicit repository-qualified `sources` specs for `AdrIngestor.syncAdrsToGraph`.
 *
 * Returns both `neomjs/neo-agent-brain` and `neomjs/neo` (`<brainRoot>/node_modules/neo.mjs`)
 * whenever at least one ADR directory exists on disk so a missing Engine package `learn/` folder
 * still reaches `AdrIngestor` and surfaces as a loud per-repository failure rather than a silent
 * green phase. Returns `[]` when neither directory exists.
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
        ].filter(spec => Boolean(spec.repository));

    return candidates.some(spec => existsSync(path.resolve(spec.sourceRoot, spec.decisionsDir)))
        ? candidates
        : [];
}

/**
 * @summary Classifies an `AdrIngestor.syncAdrsToGraph` outcome into a bounded REM phase status,
 * optional warning message, and per-repository audit details for `RemDigestion.finishPhase`.
 *
 * Never marks missing/empty ADR sources or zero-decision runs `'completed'` (returns `'skipped'`
 * with `reason: 'no-adr-sources'`), and never silently drops refused or failed ADRs into
 * `'completed'` (returns `'failed'` with per-repository counts and bounded failure samples).
 *
 * @param {Object|null|undefined} syncResult Return payload from `AdrIngestor.syncAdrsToGraph`.
 * @param {Array<Object>} [sources=[]] Resolved ADR source specs passed to `syncAdrsToGraph`.
 * @returns {{phaseStatus: ('completed'|'skipped'|'failed'), warningMessage: String|null, details: Object}}
 */
export function summarizeAdrIngestPhaseOutcome(syncResult, sources = []) {
    const
        stats         = syncResult && typeof syncResult === 'object' ? syncResult : {},
        refusedList   = Array.isArray(stats.refused) ? stats.refused : [],
        errorsList    = Array.isArray(stats.errors) ? stats.errors : [],
        perRepository = {};

    for (const [repoKey, entry] of Object.entries(stats.perRepository || {})) {
        const upserted = Number(entry?.upserted || 0),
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

    const
        repoValues = Object.values(perRepository),
        upserted   = Number(stats.adrsUpserted || 0),
        skipped    = Number(stats.adrsSkipped || 0),
        processed  = Number(stats.adrsProcessed || 0),
        admitted   = upserted + skipped,
        refused    = Math.max(refusedList.length, repoValues.reduce((sum, r) => sum + r.refused, 0)),
        repoFailed = repoValues.reduce((sum, r) => sum + r.failed, 0),
        failed     = repoFailed + Math.max(0, errorsList.length - refused - repoFailed),
        errorCount = Math.max(errorsList.length, refused + failed);

    if (refused > 0 || failed > 0) {
        const repoSummary = Object.entries(perRepository)
            .map(([ns, c]) => `${ns}: admitted=${c.admitted}, refused=${c.refused}, failed=${c.failed}`)
            .join('; ');

        return {
            phaseStatus   : 'failed',
            warningMessage: `[RemDigestion] ADR graph sync reported refusals/failures `
                + `(admitted=${admitted}, refused=${refused}, failed=${failed}`
                + `${repoSummary ? `; ${repoSummary}` : ''}).`,
            details: {
                processed, admitted, upserted, skipped, refused, failed, errorCount, perRepository,
                ...(refusedList.length > 0 ? {
                    refusedSamples: refusedList.slice(0, 5).map(item => ({
                        file        : item?.file ?? null,
                        canonicalKey: item?.canonicalKey ?? null,
                        namespace   : item?.namespace ?? null,
                        code        : item?.code ?? null,
                        message     : String(item?.message || item).slice(0, 240)
                    }))
                } : {}),
                ...(errorsList.length > 0 ? {errors: errorsList.slice(0, 5).map(err => String(err).slice(0, 240))} : {})
            }
        };
    }

    if (!Array.isArray(sources) || sources.length === 0 || admitted === 0) {
        return {
            phaseStatus   : 'skipped',
            warningMessage: '[RemDigestion] No ADR sources or decisions available; skipping adrIngest phase (reason: no-adr-sources).',
            details       : {
                reason: 'no-adr-sources', reasonCode: 'no-adr-sources',
                processed, admitted: 0, upserted: 0, skipped: 0, refused: 0, failed: 0, errorCount: 0, perRepository
            }
        };
    }

    return {
        phaseStatus   : 'completed',
        warningMessage: null,
        details       : {processed, admitted, upserted, skipped, refused: 0, failed: 0, errorCount: 0, perRepository}
    };
}
