import {acquireAntigravityUpdate}   from './antigravityUpdate.mjs';
import {acquireClaudeDesktopUpdate} from './claudeDesktopUpdate.mjs';
import {acquireCodexDesktopUpdate}  from './codexDesktopUpdate.mjs';
import {
    HARNESS_GENERATION_FAMILIES,
    selectHarnessGeneration
} from './harnessGeneration.mjs';

/**
 * @module ai/services/fleet/wireFleetHarnessAcquisition
 * @summary The Fleet's own harness updates. The operator runs the vendor apps only as Fleet seats and every
 * seat's own updater is off, so nothing else ever brings a new build. For each GUI family whose seats start
 * from admitted generations, this job runs the family's acquisition (fetch from the vendor feed, verify,
 * admit) shortly after the Fleet server starts and then on an interval. A seat moves to the new build at its
 * next Start; the job never touches a running seat and never delays a Start.
 */

/** Each family's acquisition, and the candidate version its result names. A family without one has no source yet. */
export const HARNESS_ACQUIRERS = Object.freeze({
    'antigravity'   : Object.freeze({
        acquire: ({root, installedBundle}) => acquireAntigravityUpdate({root, ...(installedBundle && {appBundle: installedBundle})}),
        version: result => result?.check?.candidate?.version ?? null
    }),
    'claude-desktop': Object.freeze({
        acquire: ({root, installedBundle}) => acquireClaudeDesktopUpdate({root, ...(installedBundle && {appBundle: installedBundle})}),
        version: result => result?.check?.candidate?.version ?? null
    }),
    'codex-desktop' : Object.freeze({
        acquire: ({root, installedBundle}) => acquireCodexDesktopUpdate({root, ...(installedBundle && {appBundle: installedBundle})}),
        version: result => result?.candidate?.shortVersion ?? null
    })
});

const
    // Starts that run at boot finish first; a run copies, signs-checks and probes several hundred MB.
    BOOT_DELAY_MS         = 2 * 60 * 1000,
    // 2^31 - 1: Node runs a timer longer than this after 1 ms instead, which would poll the vendor feeds in a tight loop.
    MAX_TIMER_MS          = 2_147_483_647,
    MAX_RECENT_REJECTIONS = 5;

const
    boundText   = (value, max = 300) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null,
    safeVersion = value => typeof value === 'string' && value.trim() && !/[\\/]/.test(value) ? value.trim().slice(0, 64) : null;

/**
 * @summary Bounded, secret-free summary of every managed GUI family's harness generation state for
 * read-observe Fleet wire surfaces: joins ownership/host-gate status, live `wireFleetHarnessAcquisition`
 * check status (array or zero-arg reader callback), the newest present admitted generation, and the most
 * recent ledger rejections (capped and stripped of host paths). An unreadable ledger or throwing reader
 * degrades honestly without throwing.
 * @param {Object} lifecycle `FleetLifecycleService` collaborator.
 * @param {Array<Object>|Function|null} [acquisitionStatusOrReader=null] Live status array or zero-arg reader.
 * @returns {Array<Object>|null} One entry per {@link HARNESS_GENERATION_FAMILIES} key, or `null` when unwired.
 */
export function summarizeHarnessGenerations(lifecycle, acquisitionStatusOrReader = null) {
    if (typeof lifecycle?.harnessGenerationOwnership !== 'function' ||
        typeof lifecycle?.getHarnessGenerationRoot !== 'function' ||
        typeof lifecycle?.getHarnessGenerationStore !== 'function') return null;

    let acquisitionStatus = null;

    if (typeof acquisitionStatusOrReader === 'function') {
        try { acquisitionStatus = acquisitionStatusOrReader() ?? null } catch {}
    } else if (Array.isArray(acquisitionStatusOrReader)) {
        acquisitionStatus = acquisitionStatusOrReader
    }

    const
        acqByFamily = new Map((Array.isArray(acquisitionStatus) ? acquisitionStatus : [])
            .filter(entry => entry && typeof entry.family === 'string')
            .map(entry => [entry.family, entry])),
        root        = lifecycle.getHarnessGenerationRoot(),
        store       = lifecycle.getHarnessGenerationStore();

    return Object.keys(HARNESS_GENERATION_FAMILIES).map(family => {
        const
            ownership = lifecycle.harnessGenerationOwnership(family),
            acq       = acqByFamily.get(family) ?? null;

        let
            selectedEntry    = null,
            admittedAt       = null,
            recentRejections = [],
            ledgerError      = null;

        try {
            const
                admitted = store.list({root, family}),
                ledger   = store.readLedger({root, family});

            if (ownership.optedIn && admitted.length) {
                selectedEntry = admitted[0];
                admittedAt    = (ledger?.admitted ?? []).find(entry => entry?.id === selectedEntry.id)?.at ?? null
            }

            recentRejections = [...(ledger?.rejected ?? [])].reverse().slice(0, MAX_RECENT_REJECTIONS).map(entry => ({
                id          : typeof entry?.id === 'string' ? entry.id : null,
                shortVersion: safeVersion(entry?.shortVersion),
                buildVersion: safeVersion(entry?.buildVersion),
                at          : typeof entry?.at === 'string' ? entry.at : null,
                reason      : boundText(entry?.reason)
            }))
        } catch (error) {
            ledgerError = boundText(error?.code ?? error?.message ?? 'ledger-unreadable')
        }

        return {
            family,
            optedIn         : ownership.optedIn,
            optInReason     : boundText(ownership.reason),
            state           : acq?.state ?? (ledgerError ? 'unavailable' : ownership.optedIn ? 'pending' : 'not-opted-in'),
            outcome         : acq?.outcome ?? null,
            lastCheckAt     : typeof acq?.lastCheckAt === 'string' ? acq.lastCheckAt : null,
            candidateVersion: safeVersion(acq?.candidateVersion),
            selectedVersion : safeVersion(selectedEntry?.shortVersion) ?? safeVersion(acq?.selectedVersion),
            selected        : selectedEntry ? {
                generationId: selectedEntry.id,
                shortVersion: safeVersion(selectedEntry.shortVersion),
                buildVersion: safeVersion(selectedEntry.buildVersion),
                at          : typeof admittedAt === 'string' ? admittedAt : null,
                provenAt    : typeof selectedEntry.provenAt === 'string' ? selectedEntry.provenAt : null
            } : null,
            reason          : boundText(acq?.reason ?? ownership.reason ?? ledgerError),
            ledgerError,
            recentRejections
        }
    })
}

/**
 * @summary Wire the acquisition job: one run per family soon after boot, then one every `intervalMs`.
 * Runs for one family never overlap, and a run that throws is recorded for its family without stopping
 * the others. A family that is not opted in, or has no acquisition, is never fetched.
 * @param {Object} options
 * @param {Function} options.context `(family) => {optedIn, reason, root, installedBundle}`, normally
 * `FleetLifecycleService#harnessAcquisitionContext`, so the job and a Start read one opt-in; `reason` says why
 * a family is not opted in when the host, not the leaf, decided it.
 * @param {Number} options.intervalMs Milliseconds between runs.
 * @param {Number} [options.bootDelayMs=BOOT_DELAY_MS] Delay before the first run.
 * @param {Object} [options.acquirers=HARNESS_ACQUIRERS] `{[family]: {acquire, version}}`.
 * @param {Function} [options.select=selectHarnessGeneration] Reads the family's selected generation.
 * @param {Function|null} [options.retire=null] `(family) => Promise<{retired, kept, reason?}>`, normally
 * `FleetLifecycleService#retireHarnessGenerations`: runs after each opted-in family's acquisition, in the same
 * turn, so the store never grows past what the seats hold.
 * @param {Function} [options.now] Clock seam.
 * @param {Function|null} [options.onUpdate=null] Optional `(entry, previousEntry) => void` invoked when a
 * family's settled status changes (`state`, `outcome`, `selectedVersion`, `candidateVersion`, or `reason`)
 * or records an admission, rejection, or failure. Exceptions thrown by `onUpdate` are isolated.
 * @param {Object} [options.log=console]
 * @returns {{pulse: Function, status: Function, stop: Function}|null} `null` without a context, a positive finite
 * interval or a finite boot delay. A delay longer than a Node timer holds (about 24.8 days) runs at that length.
 */
export function wireFleetHarnessAcquisition({
    context,
    intervalMs,
    bootDelayMs = BOOT_DELAY_MS,
    acquirers   = HARNESS_ACQUIRERS,
    select      = selectHarnessGeneration,
    retire      = null,
    now         = () => new Date(),
    onUpdate    = null,
    log         = console
} = {}) {
    if (typeof context !== 'function' || !(Number.isFinite(intervalMs) && intervalMs > 0) ||
        !(Number.isFinite(bootDelayMs) && bootDelayMs >= 0)) return null;

    const
        families = Object.keys(HARNESS_GENERATION_FAMILIES),
        status   = new Map(families.map(family => [family, {family, state: 'pending'}])),
        running  = new Map();

    let stopped = false;

    // A retirement that throws or keeps everything is recorded beside the check, never instead of it.
    const retireFamily = async family => {
        try {
            const {retired = [], reason = null} = await retire(family) ?? {};

            return reason ? {retired, retireReason: reason} : {retired}
        } catch (error) {
            return {retired: [], retireReason: error?.code ?? error?.message ?? String(error)}
        }
    };

    const runFamily = family => {
        if (stopped || running.has(family)) return running.get(family) ?? Promise.resolve(status.get(family));

        const run = (async () => {
            const {optedIn, reason, root, installedBundle} = context(family), acquirer = acquirers[family];

            if (!optedIn)  return {family, state: 'not-opted-in', ...(reason && {reason})};
            if (!acquirer) return {family, state: 'no-source'};

            const lastCheckAt = now().toISOString();

            let entry;

            try {
                const result = await acquirer.acquire({root, installedBundle});

                let selectedVersion = null;

                // an unreadable ledger leaves the selection unknown, never the check
                try { selectedVersion = select({root, family})?.shortVersion ?? null } catch {}

                entry = {family, state: 'checked', lastCheckAt, outcome: result?.status ?? null,
                    candidateVersion: acquirer.version(result), selectedVersion, reason: result?.reason ?? null}
            } catch (error) {
                entry = {family, state: 'failed', lastCheckAt, outcome: null, reason: error?.code ?? error?.message ?? String(error)}
            }

            return retire ? {...entry, ...await retireFamily(family)} : entry
        })().catch(error => ({family, state: 'failed', outcome: null, reason: error?.message ?? String(error)}))
            .then(entry => {
                const previous = status.get(family);
                status.set(family, entry);
                if (entry.state === 'checked' || entry.state === 'failed') {
                    log.log(`[fleet] harness acquisition ${family}: ${entry.state} ${entry.outcome ?? ''} ` +
                        `(candidate ${entry.candidateVersion ?? '-'}, selected ${entry.selectedVersion ?? '-'})${entry.reason ? `: ${entry.reason}` : ''}` +
                        `${entry.retired?.length ? `; retired ${entry.retired.length}` : ''}${entry.retireReason ? `; retirement kept everything: ${entry.retireReason}` : ''}`)
                }
                const changed = previous?.state !== entry.state
                    || previous?.outcome !== entry.outcome
                    || previous?.selectedVersion !== entry.selectedVersion
                    || previous?.candidateVersion !== entry.candidateVersion
                    || previous?.reason !== entry.reason
                    || entry.state === 'failed'
                    || entry.outcome === 'admitted'
                    || entry.outcome === 'rejected';
                if (changed && typeof onUpdate === 'function') {
                    try { onUpdate({...entry}, previous ? {...previous} : null) } catch {}
                }
                return entry
            })
            .finally(() => running.delete(family));

        running.set(family, run);
        return run
    };

    const
        pulse     = () => Promise.all(families.map(runFamily)),
        bootTimer = setTimeout(pulse, Math.min(bootDelayMs, MAX_TIMER_MS)),
        timer     = setInterval(pulse, Math.min(intervalMs, MAX_TIMER_MS));

    bootTimer.unref?.();
    timer.unref?.();

    return {
        pulse,
        /** @summary One entry per family: `pending`, `not-opted-in`, `no-source`, `checked` or `failed`. */
        status: () => families.map(family => ({...status.get(family)})),
        /**
         * @summary Stops further runs. A run in flight is not awaited: it can be a download of several hundred
         * MB, and a shutdown must not wait for it. Its staging is swept by the family's next run.
         */
        stop() {
            stopped = true;
            clearTimeout(bootTimer);
            clearInterval(timer)
        }
    }
}

export default wireFleetHarnessAcquisition;
