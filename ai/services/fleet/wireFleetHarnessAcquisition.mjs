import {acquireAntigravityUpdate}   from './antigravityUpdate.mjs';
import {acquireClaudeDesktopUpdate} from './claudeDesktopUpdate.mjs';
import {acquireCodexDesktopUpdate}  from './codexDesktopUpdate.mjs';
import {
    HARNESS_GENERATION_FAMILIES,
    isHarnessGenerationId,
    pendingTrialHarnessGeneration,
    selectHarnessGeneration
} from './harnessGeneration.mjs';
import {launchRefusalOf}            from '../../../src/fleet/contract/launchAuthority.mjs';

/**
 * @module ai/services/fleet/wireFleetHarnessAcquisition
 * @summary The Fleet's own harness updates. The operator runs the vendor apps only as Fleet seats and every
 * seat's own updater is off, so nothing else ever brings a new build. For each GUI family whose seats start
 * from admitted generations, this job runs the family's acquisition (fetch from the vendor feed, verify,
 * admit) shortly after the Fleet server starts and then on an interval. A seat moves to the new build at its
 * next Start; the job never touches a running seat and never delays a Start.
 */

/**
 * Each family's acquisition, and the candidate version its result names. A family without one has no source yet.
 * For `claude-desktop`, an `update-available` outcome surfaces the newer manifest-announced version while
 * `admitted`, `rejected`, `already-rejected`, and `up-to-date` keep naming the digest-backed cask candidate so
 * rejection priority and admitted-build attribution stay exact.
 */
export const HARNESS_ACQUIRERS = Object.freeze({
    'antigravity'   : Object.freeze({
        acquire: ({root, installedBundle}) => acquireAntigravityUpdate({root, ...(installedBundle && {appBundle: installedBundle})}),
        version: result => result?.check?.candidate?.version ?? null
    }),
    'claude-desktop': Object.freeze({
        acquire: ({root, installedBundle}) => acquireClaudeDesktopUpdate({root, ...(installedBundle && {appBundle: installedBundle})}),
        version: result => result?.status === 'update-available'
            ? result?.check?.announcedCandidate?.version ?? result?.check?.candidate?.version ?? null
            : result?.check?.candidate?.version ?? null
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
    SAFE_VERSION_PATTERN       = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/,
    ISO_TIMESTAMP_PATTERN      = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/,
    KNOWN_ACQUISITION_OUTCOMES = new Set([
        'admitted', 'up-to-date', 'rejected', 'already-rejected', 'update-available'
    ]),
    KNOWN_HARNESS_REFUSAL_CODES = new Set([
        'copy-failed', 'bundle-metadata-invalid', 'bundle-identity-mismatch', 'signature-invalid',
        'team-identity-mismatch', 'identity-invalid', 'bundle-version-mismatch', 'gatekeeper-rejected',
        'family-probe-unavailable', 'existing-generation-invalid', 'root-must-be-absolute', 'unknown-family',
        'source-must-be-an-app-bundle', 'ledger-invalid', 'archive-extract-failed', 'archive-size-invalid',
        'archive-too-large', 'archive-fetch-failed', 'archive-empty', 'archive-size-mismatch',
        'digest-mismatch', 'extracted-bundle-ambiguous', 'verification-invalid', 'verification-required',
        'archive-acquire-failed', 'record-version-invalid', 'record-url-invalid', 'record-url-mismatch',
        'record-digest-invalid', 'record-fetch-failed', 'record-fetch-timeout', 'record-too-large', 'record-invalid',
        'fetch-unavailable', 'invalid-root', 'sparkle-config-invalid', 'sparkle-public-key-mismatch',
        'sparkle-public-key-invalid', 'sparkle-signature-invalid', 'appcast-invalid', 'appcast-fetch-failed',
        'archive-path-must-be-absolute', 'archive-length-invalid', 'archive-unreadable',
        'archive-length-mismatch', 'plist-key-unavailable', 'invalid-app-bundle-path',
        'unsupported-architecture', 'info-plist-missing', 'update-config-missing',
        'unsupported-bundle-identity', 'update-provider-unsupported', 'update-url-invalid',
        'update-url-insecure', 'manifest-empty', 'manifest-invalid', 'manifest-too-large', 'manifest-version-missing',
        'manifest-version-mismatch', 'manifest-files-missing', 'manifest-url-invalid', 'manifest-url-insecure',
        'manifest-size-invalid', 'manifest-sha512-invalid', 'sha512-mismatch', 'manifest-fetch-failed',
        'manifest-fetch-timeout', 'binding-refused'
    ]),
    KNOWN_PROBE_REFUSAL_CODES = new Set([
        'error', 'binary-path-must-be-absolute', 'packaged-main-unavailable',
        'binary-is-not-an-app-bundle-main', 'required-app-bundle-resource-unavailable',
        'app-contract-marker-missing', 'chromium-contract-marker-missing',
        'updater-disable-predicate-missing', 'unsupported-platform-or-architecture',
        'unsupported-bundle-identity', 'runtime-metadata-invalid',
        'selected-binary-path-must-be-absolute', 'selected-binary-unavailable',
        'selected-binary-is-not-antigravity-app-main', 'required-app-resource-or-fingerprint-unavailable'
    ]),
    KNOWN_BINDING_REFUSAL_CODES = new Set([
        'stale-endpoint', 'endpoint-missing', 'listener-unproven', 'browser-unavailable',
        'renderer-unproven', 'renderer-ambiguous', 'native-capability-unproven', 'route-timeout',
        'route-refused', 'route-mismatch', 'marker-unavailable', 'marker-ambiguous', 'marker-mismatch',
        'devtools-command-failed', 'project-registry-reader-required', 'verifier-required',
        'filesystem-unavailable', 'websocket-unavailable', 'profile-invalid', 'project-invalid',
        'process-identity-required', 'timeout-invalid', 'timeout', 'canceled', 'runtime-changed-during-start'
    ]),
    KNOWN_LEDGER_ERROR_CODES = new Map([
        ['ledger-invalid', 'ledger-invalid'],
        ['root-must-be-absolute', 'root-must-be-absolute'],
        ['unknown-family', 'unknown-family'],
        ['EACCES', 'ledger-permission-denied'],
        ['EPERM', 'ledger-permission-denied'],
        ['EISDIR', 'ledger-invalid'],
        ['ENOTDIR', 'ledger-invalid']
    ]),
    NETWORK_ERROR_CODES = new Set([
        'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT',
        'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
    ]);

const
    safeVersion      = value => typeof value === 'string' && SAFE_VERSION_PATTERN.test(value.trim()) ? value.trim() : null,
    safeIsoTimestamp = value => typeof value === 'string' && ISO_TIMESTAMP_PATTERN.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;

/**
 * @summary Maps a ledger read error onto a closed wire-safe diagnostic code, dropping error messages,
 * host paths, and unrecognized codes.
 * @param {*} error Thrown ledger error.
 * @returns {String}
 */
function wireLedgerErrorCode(error) {
    return KNOWN_LEDGER_ERROR_CODES.get(error?.code) ?? 'ledger-unreadable'
}

/**
 * @summary Maps a host-gate refusal message onto a closed wire-safe code, stripping host paths and prose.
 * @param {String} family Harness family key.
 * @param {*} reason Raw host-gate refusal text.
 * @returns {String|null}
 */
function wireHostGateReason(family, reason) {
    if (typeof reason !== 'string' || !reason.trim()) return null;

    const raw = reason.trim();

    if (family === 'claude-desktop' && /disableAutoUpdates/i.test(raw)) return 'host-policy-missing:disable-auto-updates';
    if (raw === 'host-policy-missing:disable-auto-updates' || raw === 'host-gate-refused') return raw;

    return 'host-gate-refused'
}

/**
 * @summary Projects an acquisition, probe, binding, or rejection refusal string onto a closed set of
 * wire-safe named refusal codes so host paths, marker payloads, and arbitrary thrown text never cross
 * the Fleet wire while actionable refusal categories stay intact.
 * @param {*} reason Raw refusal or error diagnostic string.
 * @param {Object} [options]
 * @param {String} [options.fallback='acquisition-failed'] Closed fallback code for unclassified text.
 * @param {String|null} [options.family=null] Owning harness family key.
 * @returns {String|null}
 */
export function wireHarnessReasonCode(reason, {fallback = 'acquisition-failed', family = null} = {}) {
    if (typeof reason !== 'string' || !reason.trim()) return null;

    const raw = reason.trim();

    if (KNOWN_HARNESS_REFUSAL_CODES.has(raw)) return raw;

    if (raw.startsWith('probe-refused:')) {
        const sub = raw.slice('probe-refused:'.length).split(':')[0];
        return KNOWN_PROBE_REFUSAL_CODES.has(sub) ? `probe-refused:${sub}` : 'probe-refused:unknown'
    }

    if (raw.startsWith('binding-refused:')) {
        const sub = raw.slice('binding-refused:'.length).split(':')[0];
        return KNOWN_BINDING_REFUSAL_CODES.has(sub) ? `binding-refused:${sub}` : 'binding-refused'
    }

    if (family === 'claude-desktop' && /disableAutoUpdates/i.test(raw)) return 'host-policy-missing:disable-auto-updates';
    if (NETWORK_ERROR_CODES.has(raw)) return 'network-error';
    if (raw === 'EACCES' || raw === 'EPERM') return 'permission-denied';

    return fallback
}

/**
 * @summary Creates a per-read projector for `FleetManager#fleetRuntimeStatus` that memoizes per-family
 * selected and waiting-trial generations and reads unredacted seat definitions to project per-seat
 * harness fields: `harnessGeneration` is reported ONLY while the seat is running,
 * `selectedHarnessGeneration` names the build the next normal managed Start takes (newest proven for
 * Antigravity, or newest admitted before any build is proven), and `pendingTrialGeneration` names
 * `{id, shortVersion, buildVersion}` when a newer admitted Antigravity build awaits an explicit
 * trial (omitted on raw runtime rows when none waits; normalized to `null` by `fleetCockpitStatus`).
 * Unreadable ledgers degrade cleanly without throwing.
 * @param {Object} lifecycle `FleetLifecycleService` collaborator.
 * @returns {Function} `(row, agent, status) => void`
 */
export function createSeatHarnessProjector(lifecycle) {
    const
        familyCache = new Map(),
        registry    = lifecycle?.getRegistry?.();

    return (row, agent, status) => {
        if (status?.running && status.harnessGeneration != null) {
            row.harnessGeneration = status.harnessGeneration
        }

        const
            rawAgent = registry?.getDefinition?.(agent.id) ?? agent,
            family   = rawAgent?.harnessType;

        if (!family || !Object.hasOwn(HARNESS_GENERATION_FAMILIES, family) ||
            rawAgent.metadata?.launch || launchRefusalOf(rawAgent) ||
            typeof lifecycle?.selectedHarnessGeneration !== 'function') return;

        if (!familyCache.has(family)) {
            let selected     = null,
                pendingTrial = null;

            try {
                const entry = lifecycle.selectedHarnessGeneration(family);

                if (isHarnessGenerationId(entry?.id)) {
                    selected = {
                        generationId: entry.id,
                        shortVersion: safeVersion(entry.shortVersion),
                        buildVersion: safeVersion(entry.buildVersion)
                    }
                }
            } catch {}

            try {
                const candidate = typeof lifecycle.pendingTrialHarnessGeneration === 'function'
                    ? lifecycle.pendingTrialHarnessGeneration(family)
                    : lifecycle.harnessGenerationsOptedIn?.(family) && typeof lifecycle.harnessGenerationsOf === 'function'
                        ? pendingTrialHarnessGeneration({family, generations: lifecycle.harnessGenerationsOf(family)})
                        : null;

                if (isHarnessGenerationId(candidate?.id)) {
                    pendingTrial = {
                        id          : candidate.id,
                        shortVersion: safeVersion(candidate.shortVersion),
                        buildVersion: safeVersion(candidate.buildVersion)
                    }
                }
            } catch {}

            familyCache.set(family, {selected, pendingTrial})
        }

        const {selected, pendingTrial} = familyCache.get(family);

        if (selected != null)     row.selectedHarnessGeneration = selected;
        if (pendingTrial != null) row.pendingTrialGeneration    = pendingTrial
    }
}

/**
 * @summary Bounded, wire-safe summary of every managed GUI family's harness generation state for
 * read-observe Fleet wire surfaces: derives current family state and selection strictly from live
 * ownership and the readable admitted store, preserves prior acquisition checks as last-check history,
 * and projects all host-gate, ledger, acquisition, and rejection diagnostics onto closed named codes.
 * An unreadable ledger or throwing reader degrades honestly without throwing.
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
            ownership   = lifecycle.harnessGenerationOwnership(family),
            acq         = acqByFamily.get(family) ?? null,
            optInReason = ownership.optedIn ? null : wireHostGateReason(family, ownership.reason);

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
                id          : isHarnessGenerationId(entry?.id) ? entry.id : null,
                shortVersion: safeVersion(entry?.shortVersion),
                buildVersion: safeVersion(entry?.buildVersion),
                at          : safeIsoTimestamp(entry?.at),
                reason      : wireHarnessReasonCode(entry?.reason, {fallback: 'rejection-unclassified', family})
            }))
        } catch (error) {
            ledgerError = wireLedgerErrorCode(error)
        }

        const
            selected = selectedEntry && isHarnessGenerationId(selectedEntry.id) ? {
                generationId: selectedEntry.id,
                shortVersion: safeVersion(selectedEntry.shortVersion),
                buildVersion: safeVersion(selectedEntry.buildVersion),
                at          : safeIsoTimestamp(admittedAt),
                provenAt    : safeIsoTimestamp(selectedEntry.provenAt)
            } : null,
            acqState  = acq?.state === 'checked' || acq?.state === 'failed' || acq?.state === 'no-source' ? acq.state : null,
            acqReason = acqState === 'checked' || acqState === 'failed'
                ? wireHarnessReasonCode(acq?.reason, {fallback: 'acquisition-failed', family})
                : null,
            state     = !ownership.optedIn ? 'not-opted-in'
                : ledgerError ? 'unavailable'
                : acqState ?? 'pending',
            reason    = !ownership.optedIn ? optInReason
                : ledgerError ? ledgerError
                : acqReason;

        return {
            family,
            optedIn         : ownership.optedIn,
            optInReason,
            state,
            outcome         : KNOWN_ACQUISITION_OUTCOMES.has(acq?.outcome) ? acq.outcome : null,
            lastCheckAt     : safeIsoTimestamp(acq?.lastCheckAt),
            candidateVersion: safeVersion(acq?.candidateVersion),
            selectedVersion : selected?.shortVersion ?? null,
            selected,
            reason,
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
