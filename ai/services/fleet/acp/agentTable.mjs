/**
 * @module Neo.ai.services.fleet.acp.agentTable
 * @summary Pure failure classification, status merging, 90-day manual-result staleness, semantic
 * diffing, Markdown table rendering, and green-to-red GitHub issue transition planning for the
 * public Agent Client Protocol (ACP) compatibility table (`learn/agentos/agents/README.md`).
 *
 * Kept strictly free of filesystem, network, process environment, and `AiConfig` imports so every
 * classification, staleness boundary, semantic-diff invariant, and issue transition rule stays
 * deterministic and offline-testable.
 */

import crypto from 'node:crypto';

/**
 * Number of UTC calendar days after which a hand-run manual verification date is marked `(old)`.
 * Strict inequality: 90 days is current; 91 days is old.
 * @type {Number}
 */
export const MANUAL_STALE_AFTER_DAYS = 90;

/**
 * Schema version persisted in `learn/agentos/agents/state.json`.
 * @type {Number}
 */
export const STATE_SCHEMA_VERSION = 1;

/**
 * Ordered Markdown columns rendered in `learn/agentos/agents/README.md`.
 * A two-column layout keeps every agent name, version, and check result simultaneously readable
 * at 390px mobile viewport widths without horizontal scrolling.
 * @type {ReadonlyArray<String>}
 */
export const TABLE_COLUMNS = Object.freeze([
    'Agent',
    'Checks'
]);

/**
 * Manual-walk step names projected into table columns.
 * @type {ReadonlyArray<String>}
 */
export const MANUAL_STEP_COLUMNS = Object.freeze([
    'servers',
    'permission',
    'restart',
    'wake'
]);

/**
 * Canonical short cell labels displayed in the compatibility table.
 * @type {Readonly<Object<String, String>>}
 */
export const CELL_LABELS = Object.freeze({
    archive        : 'archive',
    brokenArchive  : 'broken archive',
    failed         : 'failed',
    installFailed  : 'install failed',
    missing        : 'missing',
    noAnswer       : 'no answer',
    notTried       : 'not tried',
    passed         : 'passed',
    passedWithNoise: 'passed (stdout noise)',
    runnerFailed   : 'runner failed',
    startFailed    : 'start failed',
    stdoutNoise    : 'failed (stdout noise)',
    wrongProtocol  : 'wrong protocol'
});

/**
 * Default GitHub label applied to regression issues opened by the nightly check.
 * @type {String}
 */
export const ISSUE_LABEL = 'acp-agent-check';

const
    MS_PER_DAY        = 24 * 60 * 60 * 1000,
    ISO_DATE_RE       = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/,
    BROKEN_ARCHIVE_RE = /(?:checksum|sha-?256|sha512|integrity|corrupt|invalid archive|broken archive|bad archive|unexpected end|truncated|zlib|gzip|gunzip|tar\b|tarball|unzip|zip\b|crc|extract|unpack|download.*(?:failed|error|404|410|5\d\d)|http\s*(?:404|410|5\d\d)|e404|path traversal|archive entry)/i,
    TIMEOUT_RE        = /(?:timed?\s*out|etimedout|no end of the turn|aborted due to timeout|timeouterror|never answered|hung|deadline exceeded)/i,
    STDOUT_NOISE_RE   = /(?:non-json|stdout noise|invalid json|json-rpc|framing|unexpected token|parse error|syntaxerror|foreign line|line of more than|banner|garbage on stdout)/i,
    PROTOCOL_RE       = /(?:speaks version|unsupported.*protocol|protocol version)/i,
    ARCHIVE_MISS_RE   = /(?:archive|uvx|no build)/i,
    ISSUE_MARKER_RE   = /<!--\s*acp-agent-table:agent-id=([a-z0-9._-]+)\s*-->/i;

/**
 * @summary Collapses line breaks and repeated whitespace into a single trimmed line for display text.
 * @param {*} value
 * @returns {String}
 * @private
 */
function normalizeText(value) {
    return String(value ?? '')
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
}

/**
 * @summary Escapes text for safe inclusion inside a single Markdown table cell, including angle
 * brackets so `<br>` cell formatting cannot be broken by foreign registry text.
 * @param {*} value
 * @returns {String}
 * @private
 */
function escapeCell(value) {
    return normalizeText(value)
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

/**
 * @summary Reports whether a normalized `startsStatus` represents a successful ACP handshake
 * (either clean `green` or warning `warn` when stdout noise preceded a valid handshake).
 * @param {String|null|undefined} status
 * @returns {Boolean}
 * @private
 */
function isStartHealthy(status) {
    return status === 'green' || status === 'warn'
}

/**
 * @summary Finds a step record by name inside a Walk report's `steps` array.
 * @param {Object[]} steps
 * @param {String}   name
 * @returns {Object|null}
 * @private
 */
function findStep(steps, name) {
    if (!Array.isArray(steps)) return null;

    return steps.find(step => step && step.name === name) ?? null
}

/**
 * @summary Parses an ISO date (`YYYY-MM-DD` or full ISO-8601 timestamp) into UTC midnight epoch ms.
 * @param {Date|Number|String|null|undefined} value
 * @returns {Number|null}
 */
export function parseUtcDayMs(value) {
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return null;
        return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate())
    }

    if (typeof value === 'number' && Number.isFinite(value)) {
        const d = new Date(value);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
    }

    if (typeof value !== 'string') return null;

    const trimmed = value.trim();
    const match   = ISO_DATE_RE.exec(trimmed);

    if (match) {
        const year  = Number(match[1]);
        const month = Number(match[2]);
        const day   = Number(match[3]);
        const ms    = Date.UTC(year, month - 1, day);
        const check = new Date(ms);

        if (check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day) {
            return ms
        }

        return null
    }

    const parsed = Date.parse(trimmed);

    if (Number.isNaN(parsed)) return null;

    const d = new Date(parsed);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

/**
 * @summary Normalizes a date value into `YYYY-MM-DD`, or `null` when invalid.
 * @param {Date|Number|String|null|undefined} value
 * @returns {String|null}
 */
export function formatIsoDate(value) {
    const dayMs = parseUtcDayMs(value);

    if (dayMs === null) return null;

    return new Date(dayMs).toISOString().slice(0, 10)
}

/**
 * @summary Reports whether a manual verification date is strictly older than 90 UTC calendar days
 * relative to `now`.
 * @param {String|Date|Number|null|undefined} dateValue
 * @param {Date|Number|String}                [now=new Date()]
 * @returns {Boolean}
 */
export function isManualReportOld(dateValue, now = new Date()) {
    const reportMs = parseUtcDayMs(dateValue);
    const nowMs    = parseUtcDayMs(now);

    if (reportMs === null || nowMs === null) return false;

    const ageDays = Math.floor((nowMs - reportMs) / MS_PER_DAY);

    return ageDays > MANUAL_STALE_AFTER_DAYS
}

/**
 * @summary Classifies an automated `install` + `hello` Walk report (and optional child-runner
 * metadata) into a concise table cell label and normalized health status (`green`, `red`,
 * `missing`, or `unknown`).
 *
 * Distinct failure classes are preserved explicitly so readers immediately see why an agent did
 * not start: `broken archive`, `no answer`, `stdout noise`, `wrong protocol`, `install failed`,
 * `start failed`, or `runner failed`.
 *
 * @param {Object|null|undefined} report Walk report JSON (`{agent, steps, ...}`), or `null`.
 * @param {Object}                [meta={}]
 * @param {Number|null}           [meta.exitCode=null]
 * @param {Number}                [meta.foreignLines=0]
 * @param {Boolean}               [meta.reportMissing=false]
 * @param {String}                [meta.runnerError='']
 * @param {String|null}           [meta.signal=null]
 * @param {Boolean}               [meta.timedOut=false]
 * @returns {{label: String, reason: String, status: ('green'|'warn'|'red'|'missing'|'unknown')}}
 */
export function classifyWalkFailure(report, meta = {}) {
    const
        safeMeta     = meta && typeof meta === 'object' ? meta : {},
        runnerError  = typeof safeMeta.runnerError === 'string' ? safeMeta.runnerError.trim() : '',
        foreignLines = Number(safeMeta.foreignLines ?? report?.foreignLines ?? 0) || 0,
        hasReport    = Boolean(report && typeof report === 'object' && Array.isArray(report.steps)),
        installStep  = hasReport ? findStep(report.steps, 'install') : null,
        helloStep    = hasReport ? findStep(report.steps, 'hello') : null;

    if (safeMeta.timedOut) {
        const installNote = typeof installStep?.note === 'string' ? installStep.note : '';

        if (installStep?.result === 'failed' && BROKEN_ARCHIVE_RE.test(installNote)) {
            return {label: CELL_LABELS.brokenArchive, reason: installNote, status: 'red'}
        }

        return {
            label : CELL_LABELS.noAnswer,
            reason: runnerError || helloStep?.note || 'walk timed out before answering',
            status: 'red'
        }
    }

    if (safeMeta.reportMissing || !hasReport) {
        const reason = runnerError || (safeMeta.exitCode != null
            ? `runner exited with code ${safeMeta.exitCode}`
            : (safeMeta.signal ? `runner terminated by ${safeMeta.signal}` : 'no walk report produced'));

        if (TIMEOUT_RE.test(reason)) {
            return {label: CELL_LABELS.noAnswer, reason, status: 'red'}
        }

        return {label: CELL_LABELS.runnerFailed, reason, status: 'red'}
    }

    if (!installStep) {
        if (safeMeta.exitCode && safeMeta.exitCode !== 0) {
            return {label: CELL_LABELS.runnerFailed, reason: runnerError || 'missing install step', status: 'red'}
        }

        return {label: CELL_LABELS.notTried, reason: '', status: 'unknown'}
    }

    const installNote = typeof installStep.note === 'string' ? installStep.note.trim() : '';

    if (installStep.result === 'missing') {
        const label = ARCHIVE_MISS_RE.test(installNote) ? CELL_LABELS.archive : CELL_LABELS.missing;

        return {label, reason: installNote, status: 'missing'}
    }

    if (installStep.result === 'failed') {
        if (BROKEN_ARCHIVE_RE.test(installNote)) {
            return {label: CELL_LABELS.brokenArchive, reason: installNote, status: 'red'}
        }

        if (TIMEOUT_RE.test(installNote)) {
            return {label: CELL_LABELS.noAnswer, reason: installNote, status: 'red'}
        }

        return {label: CELL_LABELS.installFailed, reason: installNote, status: 'red'}
    }

    if (installStep.result !== 'passed') {
        return {label: CELL_LABELS.notTried, reason: installNote, status: 'unknown'}
    }

    if (!helloStep || helloStep.result === 'skipped' || helloStep.result === 'blocked') {
        if (safeMeta.exitCode && safeMeta.exitCode !== 0) {
            return {label: CELL_LABELS.runnerFailed, reason: runnerError || helloStep?.note || 'hello step did not complete', status: 'red'}
        }

        return {label: CELL_LABELS.notTried, reason: helloStep?.note || '', status: 'unknown'}
    }

    const helloNote = typeof helloStep.note === 'string' ? helloStep.note.trim() : '';

    if (helloStep.result === 'passed') {
        if (foreignLines > 0 || STDOUT_NOISE_RE.test(helloNote)) {
            return {
                label : CELL_LABELS.passedWithNoise,
                reason: helloNote || `handshake succeeded after non-JSON stdout (${foreignLines} line(s))`,
                status: 'warn'
            }
        }

        return {label: CELL_LABELS.passed, reason: helloNote || installNote, status: 'green'}
    }

    if (helloStep.result === 'missing') {
        return {label: CELL_LABELS.missing, reason: helloNote, status: 'missing'}
    }

    if (STDOUT_NOISE_RE.test(helloNote) || foreignLines > 0) {
        return {label: CELL_LABELS.stdoutNoise, reason: helloNote || `non-JSON stdout (${foreignLines} line(s))`, status: 'red'}
    }

    if (TIMEOUT_RE.test(helloNote)) {
        return {label: CELL_LABELS.noAnswer, reason: helloNote, status: 'red'}
    }

    if (PROTOCOL_RE.test(helloNote)) {
        return {label: CELL_LABELS.wrongProtocol, reason: helloNote, status: 'red'}
    }

    return {label: CELL_LABELS.startFailed, reason: helloNote, status: 'red'}
}

/**
 * @summary Classifies a single hand-run manual step (`servers`, `permission`, `restart`, `wake`).
 * Unrun, skipped, or blocked steps render literally as `"not tried"`.
 * @param {Object|null|undefined} step
 * @returns {String}
 */
export function classifyManualStep(step) {
    if (!step || typeof step !== 'object') return CELL_LABELS.notTried;

    switch (step.result) {
        case 'passed' : return CELL_LABELS.passed;
        case 'missing': return CELL_LABELS.missing;
        case 'failed' : {
            const note = typeof step.note === 'string' ? step.note : '';
            return TIMEOUT_RE.test(note) ? CELL_LABELS.noAnswer : CELL_LABELS.failed
        }
        default: return CELL_LABELS.notTried
    }
}

/**
 * @summary Normalizes either an array or an ID-keyed object of walk entries into a `Map<String, Object>`.
 * @param {Array|Object|Map|null|undefined} collection
 * @returns {Map<String, {agentVersion: String|null, date: String|null, meta: Object, report: Object|null, triedBy: String|null}>}
 * @private
 */
function indexReportCollection(collection) {
    const map = new Map();

    if (!collection) return map;

    const addEntry = (fallbackId, raw) => {
        if (!raw || typeof raw !== 'object') return;

        const
            isWrapped  = Object.hasOwn(raw, 'report') || Object.hasOwn(raw, 'meta'),
            report     = isWrapped ? (raw.report ?? null) : raw,
            meta       = isWrapped && raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
            agentId    = raw.agentId ?? meta.agentId ?? report?.agent?.id ?? fallbackId,
            rawVersion = raw.agentVersion ?? meta.agentVersion ?? report?.registryVersion ?? report?.agentVersion ?? report?.agent?.version ?? null;

        if (!agentId || typeof agentId !== 'string') return;

        map.set(agentId, {
            agentVersion: rawVersion ? normalizeText(rawVersion) : null,
            date        : raw.date ?? meta.date ?? report?.date ?? null,
            meta,
            report,
            triedBy     : raw.triedBy ?? meta.triedBy ?? report?.triedBy ?? null
        })
    };

    if (collection instanceof Map) {
        for (const [key, value] of collection.entries()) {
            addEntry(key, value)
        }
    } else if (Array.isArray(collection)) {
        for (const item of collection) {
            addEntry(null, item)
        }
    } else if (typeof collection === 'object') {
        for (const [key, value] of Object.entries(collection)) {
            addEntry(key, value)
        }
    }

    return map
}

/**
 * @summary Projects one merged row down to strictly semantic fields (excluding automated walk run
 * dates, elapsed durations, and diagnostic notes) for deterministic change detection.
 * @param {Object} row
 * @returns {Object}
 */
export function toSemanticRow(row) {
    return {
        date         : row.date,
        id           : row.id,
        isOld        : Boolean(row.isOld),
        manualDate   : row.manualDate ?? null,
        manualVersion: row.manualVersion ?? null,
        name         : row.name,
        permission   : row.permission,
        restart      : row.restart,
        servers      : row.servers,
        starts       : row.starts,
        startsStatus : row.startsStatus,
        startsVersion: row.startsVersion ?? null,
        triedBy      : row.triedBy,
        version      : row.version,
        wake         : row.wake
    }
}

/**
 * @summary Computes a deterministic SHA-256 digest over canonical semantic rows, ignoring
 * automated walk dates and elapsed seconds so unchanged nightly runs never produce a diff.
 * @param {Object[]} semanticRows
 * @returns {String}
 */
export function computeSemanticDigest(semanticRows) {
    const canonical = (semanticRows ?? []).map(toSemanticRow);

    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/**
 * @summary Sorts agent records alphabetically by display name (case-insensitive), tie-broken by `id`.
 * @param {Object[]} items
 * @returns {Object[]}
 */
export function sortAgentsByName(items) {
    return [...(items ?? [])].sort((a, b) => {
        const
            nameA   = String(a?.name || a?.id || ''),
            nameB   = String(b?.name || b?.id || ''),
            nameCmp = nameA.localeCompare(nameB, 'en', {sensitivity: 'base'});

        return nameCmp !== 0 ? nameCmp : String(a?.id || '').localeCompare(String(b?.id || ''), 'en')
    })
}

/**
 * @summary Combines the current ACP registry catalog, automated `install`/`hello` reports, hand-run
 * manual reports, and the previous state snapshot into sorted table rows, semantic change status,
 * removed-agent records, and green-to-red / red-to-green transitions.
 *
 * Enforces three integrity invariants:
 * 1. Every published automated or manual result is strictly bound to the release version actually
 *    tried (`agentVersion` vs current registry `version`); a version bump resets results to
 *    `not tried` until the new release is checked.
 * 2. Omitting an agent from `autoReports` (subset runs or manual-only table regenerations)
 *    preserves its prior automated result from `previousSnapshot` while its version matches.
 * 3. Missing agents are declared removed ONLY when `registryAuthoritative` is `true`; fallback or
 *    incomplete snapshots retain prior rows instead of falsely declaring removals.
 *
 * @param {Object}                      options
 * @param {Object[]}                    options.registryAgents        Current validated registry agents.
 * @param {Object|Array|Map}            [options.autoReports={}]      Automated walk reports keyed by agent id.
 * @param {Object|Array|Map}            [options.manualReports={}]    Hand-run walk reports keyed by agent id.
 * @param {Object|null}                 [options.previousSnapshot=null] Prior `state.json` snapshot.
 * @param {Boolean}                     [options.registryAuthoritative=false] True only for complete live registry snapshots.
 * @param {Date|Number|String}          [options.now=new Date()]      Clock anchor for 90-day staleness.
 * @returns {{
 *   changed          : Boolean,
 *   changedFailures  : Object[],
 *   commitMessage    : String,
 *   nextSnapshot     : Object,
 *   recoveries       : Object[],
 *   regressions      : Object[],
 *   removedAgents    : Array<{id: String, name: String}>,
 *   removedCommitNote: String|null,
 *   rows             : Object[],
 *   semanticDigest   : String
 * }}
 */
export function mergeAgentStatus({
    registryAgents        = [],
    autoReports           = {},
    manualReports         = {},
    previousSnapshot      = null,
    registryAuthoritative = false,
    now                   = new Date()
} = {}) {
    const
        autoMap         = indexReportCollection(autoReports),
        manualMap       = indexReportCollection(manualReports),
        sortedAgents    = sortAgentsByName(registryAgents),
        currentIds      = new Set(sortedAgents.map(agent => agent.id)),
        previousAgents  = Array.isArray(previousSnapshot?.agents) ? previousSnapshot.agents : [],
        prevById        = new Map(previousAgents.map(agent => [agent.id, agent])),
        rows            = [],
        regressions     = [],
        changedFailures = [],
        recoveries      = [];

    for (const agent of sortedAgents) {
        const
            prev           = prevById.get(agent.id) ?? null,
            autoEntry      = autoMap.get(agent.id) ?? null,
            manualEntry    = manualMap.get(agent.id) ?? null,
            currentVersion = normalizeText(agent.version || ''),
            displayVersion = currentVersion || normalizeText(
                autoEntry?.agentVersion ||
                manualEntry?.agentVersion ||
                '—'
            );

        let startsInfo    = {label: CELL_LABELS.notTried, reason: '', status: 'unknown'},
            startsVersion = null;

        if (autoEntry) {
            const triedVersion = autoEntry.agentVersion;

            if (!triedVersion || !currentVersion || triedVersion === currentVersion) {
                startsInfo    = classifyWalkFailure(autoEntry.report, autoEntry.meta);
                startsVersion = startsInfo.status !== 'unknown'
                    ? (triedVersion || currentVersion || null)
                    : null
            }
        } else if (prev && prev.starts && prev.starts !== CELL_LABELS.notTried) {
            const prevStartsVersion = normalizeText(prev.startsVersion ?? prev.version ?? '') || null;

            if (!currentVersion || !prevStartsVersion || prevStartsVersion === currentVersion) {
                startsInfo    = {label: prev.starts, reason: '', status: prev.startsStatus || 'unknown'};
                startsVersion = prevStartsVersion || currentVersion || null
            }
        }

        const
            manualTriedVersion = manualEntry?.agentVersion ?? null,
            manualApplies      = Boolean(
                manualEntry &&
                (!manualTriedVersion || !currentVersion || manualTriedVersion === currentVersion)
            ),
            manualSteps        = manualApplies ? (manualEntry?.report?.steps ?? null) : null,
            servers            = classifyManualStep(findStep(manualSteps, 'servers')),
            permission         = classifyManualStep(findStep(manualSteps, 'permission')),
            restart            = classifyManualStep(findStep(manualSteps, 'restart')),
            wake               = classifyManualStep(findStep(manualSteps, 'wake')),
            manualDate         = manualApplies ? formatIsoDate(manualEntry.date) : null,
            isOld              = Boolean(manualDate && isManualReportOld(manualDate, now)),
            dateCell           = manualDate ? (isOld ? `${manualDate} (old)` : manualDate) : '—',
            rawTriedBy         = manualApplies && typeof manualEntry.triedBy === 'string'
                ? normalizeText(manualEntry.triedBy)
                : '',
            triedBy            = rawTriedBy || '—',
            manualVersion      = manualApplies ? (manualTriedVersion || currentVersion || null) : null,
            row                = {
                date        : dateCell,
                id          : agent.id,
                isOld,
                manualDate,
                manualVersion,
                name        : normalizeText(agent.name || agent.id),
                permission,
                restart,
                servers,
                starts      : startsInfo.label,
                startsNote  : startsInfo.reason,
                startsStatus: startsInfo.status,
                startsVersion,
                triedBy,
                version     : displayVersion,
                wake
            };

        rows.push(row);

        if (isStartHealthy(prev?.startsStatus) && row.startsStatus === 'red') {
            regressions.push({
                id     : row.id,
                name   : row.name,
                note   : row.startsNote,
                starts : row.starts,
                version: row.version
            })
        } else if (prev?.startsStatus === 'red' && row.startsStatus === 'red' && (prev.starts !== row.starts || prev.version !== row.version)) {
            changedFailures.push({
                id            : row.id,
                name          : row.name,
                note          : row.startsNote,
                previousStarts: prev.starts,
                starts        : row.starts,
                version       : row.version
            })
        } else if (prev?.startsStatus === 'red' && isStartHealthy(row.startsStatus)) {
            recoveries.push({
                id            : row.id,
                name          : row.name,
                previousStarts: prev.starts,
                starts        : row.starts,
                version       : row.version
            })
        }
    }

    const missingFromRegistry = previousAgents.filter(agent => !currentIds.has(agent.id));

    let removedAgents = [];

    if (registryAuthoritative) {
        removedAgents = sortAgentsByName(missingFromRegistry)
            .map(({id, name}) => ({id, name: normalizeText(name || id)}))
    } else if (missingFromRegistry.length > 0) {
        for (const prev of missingFromRegistry) {
            const
                manualDate = prev.manualDate ? formatIsoDate(prev.manualDate) : null,
                isOld      = Boolean(manualDate && isManualReportOld(manualDate, now)),
                dateCell   = manualDate ? (isOld ? `${manualDate} (old)` : manualDate) : (prev.date || '—');

            rows.push({
                date         : dateCell,
                id           : prev.id,
                isOld,
                manualDate,
                manualVersion: prev.manualVersion ?? null,
                name         : normalizeText(prev.name || prev.id),
                permission   : prev.permission || CELL_LABELS.notTried,
                restart      : prev.restart || CELL_LABELS.notTried,
                servers      : prev.servers || CELL_LABELS.notTried,
                starts       : prev.starts || CELL_LABELS.notTried,
                startsNote   : '',
                startsStatus : prev.startsStatus || 'unknown',
                startsVersion: prev.startsVersion ?? (prev.starts && prev.starts !== CELL_LABELS.notTried ? (prev.version || null) : null),
                triedBy      : prev.triedBy || '—',
                version      : normalizeText(prev.version || '—'),
                wake         : prev.wake || CELL_LABELS.notTried
            })
        }
    }

    const
        orderedRows       = sortAgentsByName(rows),
        removedCommitNote = removedAgents.length > 0
            ? `Removed from registry: ${removedAgents.map(agent => agent.name).join(', ')}`
            : null,
        semanticRows      = orderedRows.map(toSemanticRow),
        semanticDigest    = computeSemanticDigest(semanticRows),
        previousDigest    = previousSnapshot
            ? (typeof previousSnapshot.semanticDigest === 'string'
                ? previousSnapshot.semanticDigest
                : computeSemanticDigest(previousAgents))
            : null,
        changed           = previousDigest !== semanticDigest,
        nextSnapshot      = {
            agents       : semanticRows,
            schemaVersion: STATE_SCHEMA_VERSION,
            semanticDigest
        },
        commitLines       = ['docs(acp): update ACP agent compatibility table'];

    if (removedCommitNote || regressions.length > 0 || recoveries.length > 0) {
        commitLines.push('');
        if (removedCommitNote)  commitLines.push(`- ${removedCommitNote}`);
        if (regressions.length) commitLines.push(`- Regressions (${regressions.length}): ${regressions.map(item => `${item.name} (${item.starts})`).join(', ')}`);
        if (recoveries.length)  commitLines.push(`- Recoveries (${recoveries.length}): ${recoveries.map(item => item.name).join(', ')}`)
    }

    return {
        changed,
        changedFailures,
        commitMessage: commitLines.join('\n'),
        nextSnapshot,
        recoveries,
        regressions,
        removedAgents,
        removedCommitNote,
        rows         : orderedRows,
        semanticDigest
    }
}

/**
 * @summary Renders `learn/agentos/agents/README.md` from merged compatibility rows.
 *
 * Uses a two-column stacked layout (`Agent` + `Checks`) so every check result stays visibly paired
 * with its agent name and version at 390px phone viewport width with zero horizontal scrolling,
 * while explicitly framing the table as factual protocol verification (no rankings or quality
 * judgments).
 *
 * @param {Object}   options
 * @param {Object[]} options.rows
 * @param {Number}   [options.registryAgentCount=options.rows.length]
 * @returns {String}
 */
export function renderAgentTableMarkdown({rows = [], registryAgentCount = rows.length} = {}) {
    const
        header    = `| ${TABLE_COLUMNS.join(' | ')} |`,
        separator = `| ${TABLE_COLUMNS.map(() => '---').join(' | ')} |`,
        bodyRows  = rows.map(row => {
            const
                agentCell  = `**${escapeCell(row.name)}**<br>${escapeCell(row.version)}`,
                checksCell = [
                    `**Starts:** ${escapeCell(row.starts)}`,
                    `**Servers:** ${escapeCell(row.servers)} · **Permission:** ${escapeCell(row.permission)} · **Restart:** ${escapeCell(row.restart)} · **Wake:** ${escapeCell(row.wake)}`,
                    `**Tried by:** ${escapeCell(row.triedBy)} · **Date:** ${escapeCell(row.date)}`
                ].join('<br>');

            return `| ${agentCell} | ${checksCell} |`
        });

    const lines = [
        '# ACP Agents Compatible with Neo',
        '',
        `This table records factual [Agent Client Protocol (ACP)](https://agentclientprotocol.com) seat checks across the ${registryAgentCount} agents listed in the public ACP registry, sorted alphabetically by name.`,
        'It reports only what each check observed — no rankings, scores, or quality judgments.',
        '',
        '- **Starts** is checked automatically in an isolated container (`install` + `hello`, no account or secrets).',
        '- **Servers**, **Permission**, **Restart**, and **Wake** require an account and are filled from hand-run `npm run ai:acp-walk` reports under `reports/manual/`.',
        '- Each result is bound to the listed agent version; when a new release version appears, unverified checks reset to `not tried`.',
        '- Manual results older than 90 days are marked `(old)`.',
        '',
        header,
        separator,
        ...bodyRows,
        '',
        '## Cell key',
        '',
        '- `passed` — step succeeded cleanly.',
        '- `passed (stdout noise)` — ACP handshake succeeded, but the agent wrote non-JSON output to stdout during startup.',
        '- `not tried` — step has not been run yet for this agent version.',
        '- `archive` — distributed as a binary archive or `uvx` package (not runnable via `npx` auto-check).',
        '- `missing` — agent does not advertise this optional capability.',
        '- `broken archive` — download, checksum, or archive extraction failed.',
        '- `no answer` — agent timed out without finishing the handshake or turn.',
        '- `failed (stdout noise)` — agent wrote non-JSON output to stdout and failed to complete the ACP handshake.',
        '- `wrong protocol` — agent answered with an unsupported ACP protocol version.',
        '- `install failed` / `start failed` / `runner failed` / `failed` — step failed during setup, start, or walk execution.',
        '- `YYYY-MM-DD (old)` — hand-run result is more than 90 days old and needs a fresh walk.',
        ''
    ];

    return lines.join('\n')
}

/**
 * @summary Builds the stable HTML comment marker embedded in automated ACP agent check issues so
 * re-runs match existing open issues by agent ID rather than opening duplicates.
 * @param {String} agentId
 * @returns {String}
 */
export function buildAgentIssueMarker(agentId) {
    return `<!-- acp-agent-table:agent-id=${agentId} -->`
}

/**
 * @summary Extracts the agent ID from an automated ACP issue body marker, or returns `null`.
 * @param {String|null|undefined} body
 * @returns {String|null}
 */
export function extractAgentIdFromIssue(body) {
    if (typeof body !== 'string') return null;

    const match = ISSUE_MARKER_RE.exec(body);

    return match ? match[1] : null
}

/**
 * @summary Plans GitHub issue transitions for green-to-red regressions, updated failures on an
 * already-open issue, and red-to-green recoveries without opening duplicates or spamming comments
 * when a persistent failure is unchanged across consecutive runs.
 *
 * - Green -> red with no open issue -> `open` (1 issue per agent)
 * - Green -> red with an existing open issue -> `comment` (never open a duplicate)
 * - Still red with an existing open issue and changed failure label or version -> `comment`
 * - Still red with an existing open issue and unchanged failure label + version -> no-op
 * - Red -> green (or currently green) with an existing open issue -> `close` with recovery note
 *
 * @param {Object}        options
 * @param {Object[]}      options.rows
 * @param {Object[]}      [options.regressions=[]]
 * @param {Object[]}      [options.changedFailures=[]]
 * @param {Object[]}      [options.recoveries=[]]
 * @param {Object[]}      [options.openIssues=[]] Existing open issues (`[{number, title, body}]`).
 * @param {String|null}   [options.runUrl=null]   Optional workflow run URL cited in issue/comment bodies.
 * @returns {Array<{action: ('open'|'comment'|'close'), agentId: String, agentName: String, body: String, issueNumber?: Number, labels?: String[], title?: String}>}
 */
export function planIssueTransitions({
    rows            = [],
    regressions     = [],
    changedFailures = [],
    recoveries      = [],
    openIssues      = [],
    runUrl          = null
} = {}) {
    const
        openByAgent       = new Map(),
        regressedIds      = new Set((regressions ?? []).map(item => item.id)),
        changedFailureIds = new Set((changedFailures ?? []).map(item => item.id)),
        recoveredById     = new Map((recoveries ?? []).map(item => [item.id, item])),
        actions           = [],
        runFooter         = runUrl ? `\n\nWorkflow run: ${runUrl}` : '';

    for (const issue of openIssues ?? []) {
        const agentId = extractAgentIdFromIssue(issue?.body);

        if (agentId && !openByAgent.has(agentId)) {
            openByAgent.set(agentId, issue)
        }
    }

    for (const row of rows) {
        const existing = openByAgent.get(row.id) ?? null;

        if (row.startsStatus === 'red') {
            const detail = row.startsNote ? `\n\nObserved detail:\n\`\`\`\n${row.startsNote}\n\`\`\`` : '';

            if (existing) {
                if (regressedIds.has(row.id) || changedFailureIds.has(row.id)) {
                    actions.push({
                        action     : 'comment',
                        agentId    : row.id,
                        agentName  : row.name,
                        body       : `Nightly ACP start check failed for **${row.name}** (\`${row.id}\` @ \`${row.version}\`): \`${row.starts}\`.${detail}${runFooter}`,
                        issueNumber: existing.number
                    })
                }
            } else if (regressedIds.has(row.id)) {
                actions.push({
                    action   : 'open',
                    agentId  : row.id,
                    agentName: row.name,
                    body     : [
                        buildAgentIssueMarker(row.id),
                        `Automated nightly ACP start check transitioned from **passed** to **${row.starts}** for **${row.name}** (\`${row.id}\`, version \`${row.version}\`).`,
                        detail.trim(),
                        runFooter.trim()
                    ].filter(Boolean).join('\n\n'),
                    labels: [ISSUE_LABEL],
                    title : `ACP agent check failed: ${row.name} (${row.id})`
                })
            }
        } else if (existing && (isStartHealthy(row.startsStatus) || recoveredById.has(row.id))) {
            actions.push({
                action     : 'close',
                agentId    : row.id,
                agentName  : row.name,
                body       : `Recovered: nightly ACP start check now reports \`${row.starts}\` for **${row.name}** (\`${row.id}\` @ \`${row.version}\`). Closing automatically.${runFooter}`,
                issueNumber: existing.number
            })
        }
    }

    return actions
}

/**
 * @summary Applies planned issue transitions through an injected GitHub client seam so unit tests
 * verify every open, comment, and close call offline without network access.
 * @param {Object[]} actions
 * @param {Object}   client
 * @param {Function} client.createIssue   `({title, body, labels}) => Promise<*>`
 * @param {Function} client.createComment `({issueNumber, body}) => Promise<*>`
 * @param {Function} client.closeIssue    `({issueNumber, body}) => Promise<*>`
 * @returns {Promise<Object[]>}
 */
export async function applyIssueTransitions(actions, client) {
    const applied = [];

    for (const item of actions ?? []) {
        if (item.action === 'open') {
            const created = await client.createIssue({
                body  : item.body,
                labels: item.labels,
                title : item.title
            });
            applied.push({...item, result: created ?? null})
        } else if (item.action === 'comment') {
            const commented = await client.createComment({
                body       : item.body,
                issueNumber: item.issueNumber
            });
            applied.push({...item, result: commented ?? null})
        } else if (item.action === 'close') {
            const closed = await client.closeIssue({
                body       : item.body,
                issueNumber: item.issueNumber
            });
            applied.push({...item, result: closed ?? null})
        }
    }

    return applied
}
