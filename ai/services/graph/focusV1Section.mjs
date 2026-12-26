import {Buffer}             from 'node:buffer';
import {execFile}           from 'node:child_process';
import fs                   from 'node:fs';
import {promisify}          from 'node:util';
import {validateMergeReady} from '../../scripts/lifecycle/validateMergeReady.mjs';
import {
    mergeHoldToken,
    resolveMergeHold
} from '../github-workflow/shared/mergeHoldTokens.mjs';
import {formatGoldenPathCapturedAt} from './goldenPathTimestamp.mjs';
import {writeFileAtomicSync}        from '../shared/atomicFileWrite.mjs';

const execFileAsync = promisify(execFile);

/**
 * @module ai/services/graph/focusV1Section
 * @summary Pure builder, host-edge reader seam and default `gh` block readers, private-to-public
 * projection guard, and Markdown renderer for the Sandman handoff's `## Focus (v1)` section.
 *
 * When supplied by the host-edge reader or a dated projection, the section answers two
 * session-start questions in one bounded read (`<= 2,000` UTF-8 bytes): *where are we for v1, what
 * is missing* and *which views still need love*, alongside *reach and outbound* and *what waits
 * for the operator's word*. When a pass supplies neither a reader nor inputs (or runs on the cloud
 * plane without the host edge), each block renders `unknown` with its explicit reason.
 *
 * Load-bearing invariants:
 * 1. **Steward-owned words raw (no second status authority):** `Row state:` lines on the Fleet
 *    Manager v1 epics are copied verbatim (truncated at any `plan:` tail) and tallied by their
 *    exact state word (`passed`, `ready`, `failed`, `unknown`); `ready` is never promoted to
 *    `passed`.
 * 2. **Installed-over-source view receipt governance:** Per view key (`FOCUS_V1_VIEW_KEYS`), an
 *    `installed` receipt is replaced only by a newer `installed` receipt; a newer `source` or
 *    `fixture` receipt renders beneath it as a non-resolving note (`does not resolve installed
 *    line`). A canonical `none observed` governing line counts as `swept`, never `needing love`.
 * 3. **Schema-side `publicFlag` redaction:** Private business goals, targets, revenue, and
 *    client specifics never cross into the public projection. Any row lacking strict boolean
 *    `publicFlag: true` (or any `BUSINESS_GOAL` node) is excluded before rendering.
 * 4. **Host-edge boundary:** GitHub inputs (`ROADMAP.md` rows, views epic
 *    receipts, traffic/stars/forks, approved open PRs) arrive through the host-edge reader or an
 *    admitted dated projection; on the cloud plane without the host edge, each block renders
 *    `unknown` with its explicit boundary reason rather than fabricating empty state.
 */

/**
 * Canonical level-two Markdown heading for the Focus (v1) handoff section.
 * Maps to slug `'focus'` in `sandmanHandoffSections.headingToSectionSlug`.
 * @type {String}
 */
export const FOCUS_V1_HEADING = '## Focus (v1)';

/**
 * Producer version marker embedded at the top of `## Focus (v1)`.
 * @type {String}
 */
export const FOCUS_V1_MARKER = 'focus.v1';

/**
 * Schema version identifier for the host-edge dated Focus (v1) JSON projection.
 * @type {String}
 */
export const FOCUS_V1_PROJECTION_SCHEMA = 'focus-v1-projection.v1';

/**
 * Default filename for the admitted host-edge Focus (v1) projection written beside the handoff file.
 * @type {String}
 */
export const FOCUS_V1_PROJECTION_FILENAME = 'focus-v1-projection.json';

/**
 * Default reason emitted when the in-plane projection reader finds no projection file at the
 * configured `focusV1ProjectionPath`.
 * @type {String}
 */
export const FOCUS_V1_PROJECTION_ABSENT_REASON =
    'no Focus (v1) host-edge projection file found at the configured projection path';

/**
 * Hard UTF-8 byte ceiling on the rendered `## Focus (v1)` section so session-start handoff reads
 * stay compact (`<= 2,000` bytes).
 * @type {Number}
 */
export const FOCUS_V1_MAX_BYTES = 2000;

/**
 * Schema identifier for the business repository's `strategy/traction/outbound-ledger.json` file.
 * @type {String}
 */
export const OUTBOUND_LEDGER_SCHEMA = 'outbound-ledger.v1';

/**
 * Maximum outbound ledger rows rendered in `### reach and outbound` (`blog`, `video`, `shorts`, `social`).
 * @type {Number}
 */
export const FOCUS_V1_OUTBOUND_MAX_ROWS = 4;

/**
 * Stable dock-item view keys for Fleet Manager v1.
 * @type {ReadonlyArray<String>}
 */
export const FOCUS_V1_DOCK_VIEW_KEYS = Object.freeze([
    'fleet', 'stream', 'memories', 'operator', 'tasks', 'catchUp', 'goldenPath', 'detail'
]);

/**
 * Stable route view keys for Fleet Manager v1.
 * @type {ReadonlyArray<String>}
 */
export const FOCUS_V1_ROUTE_VIEW_KEYS = Object.freeze([
    'home', 'observatory', 'system', 'accounts', 'setup', 'chat'
]);

/**
 * Complete ordered catalog of Fleet Manager v1 view keys (`8` dock panes + `6` route views).
 * @type {ReadonlyArray<String>}
 */
export const FOCUS_V1_VIEW_KEYS = Object.freeze([...FOCUS_V1_DOCK_VIEW_KEYS, ...FOCUS_V1_ROUTE_VIEW_KEYS]);

/**
 * Plane-neutral default reason emitted when a Focus (v1) block has neither a host-edge reader nor
 * an admitted dated projection supplied for the current pass.
 * @type {String}
 */
export const FOCUS_V1_READER_ABSENT_REASON =
    'no Focus (v1) host-edge reader or admitted dated projection supplied for this pass';

/**
 * Cloud-plane boundary reason emitted when GitHub-sourced blocks are evaluated on a cloud-plane
 * pass without a host-edge reader or admitted dated projection.
 * @type {String}
 */
export const CLOUD_PLANE_HOST_EDGE_ABSENT_REASON =
    'GitHub focus inputs require a host-edge reader or admitted dated projection; this cloud-plane pass has neither';

/**
 * Default reason emitted when no public-flagged reach or outbound ledger rows are supplied.
 * @type {String}
 */
export const PRIVATE_LEDGER_ABSENT_REASON =
    'no public-flagged reach or outbound ledger rows supplied';

const INSTITUTION_REPO         = 'neomjs/neo-agent-institution';
const DEFAULT_REACH_SOURCE_URL = 'https://github.com/neomjs/neo/graphs/traffic';
const DEFAULT_REACH_QUERY      = 'gh api repos/neomjs/neo/traffic/views';

const KNOWN_ROW_STATE_PHRASES = Object.freeze([
    'passed with gaps', 'passed', 'ready', 'failed', 'unknown', 'partial', 'blocked', 'in-progress', 'pending'
]);

const PUBLIC_NUMBER_FIELDS = Object.freeze(['value', 'delta', 'count', 'repliesWaiting']);
const PUBLIC_STRING_FIELDS = Object.freeze([
    'lastPostAt', 'lastInteractionAt', 'lastPublishDate', 'cadence',
    'windowSemantics', 'claimClass', 'falsifyingQuery', 'asOf', 'sourceUrl'
]);

const GREEN_CHECK_STATES = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAIL_CHECK_STATES  = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'ERROR', 'STARTUP_FAILURE']);

const FOCUS_V1_COMPACTION_STEPS = Object.freeze([
    {v1CharCap: 220, viewCharCap: 140, includeNewerSource: true,  opPrCap: 3, compactMeta: false,     compactOutbound: false,     includeModules: true},
    {v1CharCap: 165, viewCharCap: 105, includeNewerSource: true,  opPrCap: 2, compactMeta: false,     compactOutbound: false,     includeModules: true},
    {v1CharCap: 130, viewCharCap: 80,  includeNewerSource: false, opPrCap: 2, compactMeta: false,     compactOutbound: false,     includeModules: true},
    {v1CharCap: 105, viewCharCap: 60,  includeNewerSource: false, opPrCap: 1, compactMeta: true,      compactOutbound: true,      includeModules: false},
    {v1CharCap: 85,  viewCharCap: 45,  includeNewerSource: false, opPrCap: 0, compactMeta: true,      compactOutbound: true,      includeModules: false},
    {v1CharCap: 68,  viewCharCap: 36,  includeNewerSource: false, opPrCap: 0, compactMeta: 'minimal', compactOutbound: true,      includeModules: false},
    {v1CharCap: 54,  viewCharCap: 28,  includeNewerSource: false, opPrCap: 0, compactMeta: 'minimal', compactOutbound: 'minimal', includeModules: false},
    {v1CharCap: 46,  viewCharCap: 22,  includeNewerSource: false, opPrCap: 0, compactMeta: 'minimal', compactOutbound: 'minimal', includeModules: false}
]);

/**
 * @summary Typed error signaling that a Focus (v1) GitHub source is intentionally out of reach on
 * the current deployment plane (mirrors `CensusSourceUnavailable` in `laneLandscapeCensusSource.mjs`).
 */
export class FocusSourceUnavailable extends Error {
    /**
     * @param {String} reason Deployment boundary explanation.
     */
    constructor(reason) {
        super(reason);
        this.name        = 'FocusSourceUnavailable';
        this.unavailable = true;
    }
}

/**
 * @summary Builds a refusing host-edge reader function that throws `FocusSourceUnavailable(reason)`
 * so cloud-plane callers record `unknown` with the deployment boundary reason rather than a fault
 * or a fabricated zero/empty state.
 * @param {String} [reason=CLOUD_PLANE_HOST_EDGE_ABSENT_REASON] Non-empty boundary reason.
 * @returns {Function} Async reader function that refuses with `FocusSourceUnavailable`.
 */
export function makeRefusingFocusV1Reader(reason = CLOUD_PLANE_HOST_EDGE_ABSENT_REASON) {
    if (typeof reason !== 'string' || !reason.trim()) {
        throw new TypeError('makeRefusingFocusV1Reader: a non-empty `reason` string is required');
    }

    const normalizedReason = reason.trim();

    return async () => {
        throw new FocusSourceUnavailable(normalizedReason);
    };
}

/**
 * @summary Redacts credential tokens or bearer headers from reader failure messages before they
 * enter any handoff reason string.
 * @param {*} error Error or message value.
 * @returns {String} Sanitized single-line reason.
 */
function sanitizeReaderReason(error) {
    const raw = typeof error?.message === 'string'
        ? error.message
        : typeof error === 'string'
            ? error
            : 'host-edge read failed';

    return raw
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[REDACTED]')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 160);
}

/**
 * @summary Normalizes one `·`-delimited `Row state:` segment for phrase matching.
 * @param {String} segment Raw segment text.
 * @returns {String}
 */
const cleanRowStateSegment = segment => segment
    .replace(/^[`*\s]+|[`*\s]+$/g, '')
    .split(/\s+(?:—|--)\s+/)[0]
    .trim()
    .toLowerCase();

/**
 * @summary Reports whether a normalized `Row state:` segment starts with a given state phrase.
 * @param {String} cleaned Normalized segment.
 * @param {String} phrase Candidate state word/phrase.
 * @returns {Boolean}
 */
const matchesStatePhrase = (cleaned, phrase) =>
    cleaned === phrase || new RegExp(`^${phrase}(?:[,:;]|\\s|$)`, 'i').test(cleaned);

/**
 * @summary Extracts the steward state token from a `Row state:` body after `plan:` truncation,
 * supporting both leading-state lines (`Row state: ready — ...`) and `·`-delimited multi-segment
 * epic lines (`Row state: row 1 · card half: ... · ready · 2026-10-09...`).
 * @param {String} withoutPlan Truncated `Row state:` text after `Row state:`.
 * @returns {String} Lowercased steward state word/phrase (e.g. `'passed'`, `'passed with gaps'`, `'ready'`, `'failed'`, `'unknown'`).
 */
function extractRowStateWord(withoutPlan) {
    const segments = withoutPlan.split(/\s*·\s*/);

    for (const rawSeg of segments) {
        const cleaned = cleanRowStateSegment(rawSeg);
        if (!cleaned) continue;

        const matched = KNOWN_ROW_STATE_PHRASES.find(phrase => matchesStatePhrase(cleaned, phrase));
        if (matched) return matched;
    }

    const firstSeg = segments[0]?.replace(/^[`*\s]+|[`*\s]+$/g, '').trim() || '';
    if (!/^row\s+\d+\b/i.test(firstSeg)) {
        const wordMatch = /^`?([a-zA-Z0-9_-]+)`?/.exec(firstSeg);
        if (wordMatch) return wordMatch[1].toLowerCase();
    }

    return 'unknown';
}

/**
 * @summary Parses a single `Row state:` line (or full Epic issue Markdown body) into its verbatim
 * truncated line and raw steward state word, never promoting `ready` or `passed with gaps` to `passed`.
 *
 * Truncates any trailing `plan:` clause (`· plan: ...` or `plan: ...`) per `/overview` §3 while
 * preserving the steward's exact words and state token.
 *
 * @param {String} text Raw Epic body or `Row state:` line.
 * @returns {{found: Boolean, rawLine: (String|null), stateWord: String}}
 */
export function parseRowStateLine(text) {
    const match = typeof text === 'string' && text.trim()
        ? /(?:^|\n)\s*(?:\*\*Row state:\*\*|Row state:)\s*([^\r\n]+)/i.exec(text)
        : null;
    const withoutPlan = match?.[1].replace(/\s*(?:·|—|-|,|;)?\s*\bplan:\s*.*$/i, '').trim();

    if (!withoutPlan) {
        return {found: false, rawLine: null, stateWord: 'unknown'};
    }

    return {
        found    : true,
        rawLine  : `Row state: ${withoutPlan}`,
        stateWord: extractRowStateWord(withoutPlan)
    };
}

/**
 * @summary Tallies the five Fleet Manager v1 rows from raw `Row state:` words without ever
 * promoting `ready` to `passed`.
 * @param {Object[]} rows Array of row descriptors (`{row, epic, rawLine?, body?, stateWord?}`).
 * @param {Number} [expectedRows=5] Total v1 rows expected on the ROADMAP table.
 * @returns {{total: Number, passed: Number, ready: Number, failed: Number, unknown: Number, missing: String[], normalizedRows: Object[]}}
 */
export function summarizeV1Rows(rows = [], expectedRows = 5) {
    const inputRows      = Array.isArray(rows) ? rows : [];
    const normalizedRows = [];

    for (let i = 0; i < Math.max(expectedRows, inputRows.length); i++) {
        const entry        = inputRows[i] ?? {row: i + 1};
        const rowNumber    = entry.row ?? (i + 1);
        const epicRef      = entry.epic != null ? String(entry.epic).replace(/^#?/, '#') : null;
        const fallbackWord = typeof entry.stateWord === 'string' ? entry.stateWord.toLowerCase() : 'unknown';
        const parsed       = entry.rawLine || entry.body
            ? parseRowStateLine(entry.rawLine ?? entry.body)
            : {
                found    : fallbackWord !== 'unknown',
                rawLine  : fallbackWord !== 'unknown' ? `Row state: ${entry.stateWord}` : null,
                stateWord: fallbackWord
            };
        const stateWord = parsed.found ? parsed.stateWord : 'unknown';
        const rawLine   = parsed.found
            ? parsed.rawLine
            : `unknown (${entry.reason || (epicRef ? `no Row state line on ${epicRef}` : 'no Row state line')})`;

        normalizedRows.push({row: rowNumber, epic: epicRef, rawLine, stateWord});
    }

    const counts  = {passed: 0, ready: 0, failed: 0, unknown: 0};
    const missing = [];

    for (const row of normalizedRows) {
        if (Object.hasOwn(counts, row.stateWord)) counts[row.stateWord]++;
        if (row.stateWord !== 'passed') missing.push(`r${row.row}:${row.stateWord}`);
    }

    return {total: normalizedRows.length, ...counts, missing, normalizedRows};
}

/**
 * @summary Determines whether a view receipt's `needsLove` text represents a clean sweep (`none
 * observed`) rather than an affirmative defect finding.
 * @param {String} needsLove Raw `needs love:` text.
 * @returns {Boolean} `true` when clean (`none observed` / `none`).
 */
export function isCleanNeedsLove(needsLove) {
    if (typeof needsLove !== 'string') return false;
    const normalized = needsLove.trim().toLowerCase().replace(/[.`]+$/g, '');
    return normalized === 'none observed' || normalized === 'none';
}

/**
 * @summary Normalizes a view receipt's build class into `'installed'` or `'source'`.
 * @param {String} [buildClass] Raw build class descriptor.
 * @returns {'installed'|'source'}
 */
function normalizeBuildClass(buildClass) {
    const raw = String(buildClass ?? '').trim().replace(/^`+|`+$/g, '').trim().toLowerCase();
    return raw.startsWith('installed') ? 'installed' : 'source';
}

/**
 * @summary Evaluates view receipts across declared view keys under the installed-over-source
 * governing rule (`overview-read.md` §3 & §3a).
 *
 * Rules:
 * - An `installed` receipt is replaced ONLY by a newer `installed` receipt.
 * - A newer `source` receipt never replaces or resolves an `installed` receipt; it is attached as
 *   `newerSourceLine` beneath the governing installed line.
 * - A clean governing receipt (`none observed`) raises `swept`, never `needingLove`.
 * - Keys with no receipts are listed in `unassessed`.
 *
 * @param {Object[]} receipts Array of receipt objects (`{viewKey, needsLove, buildClass, candidateSha?, profile?, observedAt?, seat?, openDesignLeaves?, sourceUrl?}`).
 * @param {Object} [options]
 * @param {String[]} [options.viewKeys=FOCUS_V1_VIEW_KEYS] Declared view keys to evaluate.
 * @returns {{swept: Number, needingLove: Number, unassessed: String[], byKey: Object<String, Object>}}
 */
export function evaluateViewReceipts(receipts = [], {viewKeys = FOCUS_V1_VIEW_KEYS} = {}) {
    const list    = Array.isArray(receipts) ? receipts : [];
    const grouped = new Map();
    const allKeys = [...new Set([...viewKeys, ...list.map(r => r?.viewKey || r?.key).filter(Boolean)])];

    list.forEach((receipt, index) => {
        const key = receipt?.viewKey || receipt?.key;
        if (typeof key !== 'string' || !key.trim()) return;

        const normalizedKey = key.trim();
        const buildClass    = normalizeBuildClass(receipt.buildClass ?? receipt.build);
        const parsedTime    = Date.parse(receipt.observedAt ?? receipt.asOf ?? '');
        const orderKey      = Number.isFinite(parsedTime) ? parsedTime : index;

        if (!grouped.has(normalizedKey)) grouped.set(normalizedKey, []);
        grouped.get(normalizedKey).push({
            viewKey         : normalizedKey,
            needsLove       : String(receipt.needsLove ?? 'unknown').trim(),
            buildClass,
            buildLabel      : receipt.buildClass || buildClass,
            profile         : receipt.profile || 'default',
            observedAt      : receipt.observedAt || receipt.asOf || 'unknown',
            seat            : receipt.seat || null,
            openDesignLeaves: Array.isArray(receipt.openDesignLeaves) ? receipt.openDesignLeaves : [],
            sourceUrl       : receipt.sourceUrl || null,
            orderKey,
            index
        });
    });

    const byKey       = {};
    const unassessed  = [];
    let   swept       = 0;
    let   needingLove = 0;

    for (const key of allKeys) {
        const entries = grouped.get(key) || [];
        if (entries.length === 0) {
            unassessed.push(key);
            byKey[key] = {status: 'unassessed', governing: null, newerSourceLine: null};
            continue;
        }

        entries.sort((a, b) => a.orderKey !== b.orderKey ? a.orderKey - b.orderKey : a.index - b.index);
        const installedEntries = entries.filter(e => e.buildClass === 'installed');
        const sourceEntries    = entries.filter(e => e.buildClass !== 'installed');
        const governing        = (installedEntries.length > 0 ? installedEntries : sourceEntries).at(-1);
        const latestSource     = installedEntries.length > 0 ? sourceEntries.at(-1) : null;
        const newerSourceLine  = latestSource && (
            latestSource.orderKey > governing.orderKey ||
            (latestSource.orderKey === governing.orderKey && latestSource.index > governing.index)
        ) ? latestSource : null;

        swept++;
        const clean = isCleanNeedsLove(governing.needsLove);
        if (!clean) needingLove++;

        byKey[key] = {status: clean ? 'clean' : 'needs-love', governing, newerSourceLine};
    }

    return {swept, needingLove, unassessed, byKey};
}

/**
 * @summary Projects business/outbound metric rows through the schema-side `publicFlag` boundary so private
 * goals, targets, revenue, or unflagged rows never enter `## Focus (v1)`.
 *
 * Fail-closed rules:
 * 1. Only plain objects with strict boolean `publicFlag === true` (top-level or in `properties`)
 *    are admitted.
 * 2. Any `BUSINESS_GOAL` node (`type === 'BUSINESS_GOAL'` or `id` starting with `'business-goal-'`)
 *    is unconditionally excluded (mechanism & metric categories public; goals & targets private).
 * 3. Only allowlisted public scalar fields are copied; private fields (`goal`, `target`, `revenue`,
 *    `client`, `price`, etc.) are never projected.
 * 4. When `allowlist` is provided (array or comma-separated string), metric rows with a `category` /
 *    `metricName` outside the allowlist are excluded.
 *
 * @param {Object[]} rows Candidate metric or outbound ledger rows.
 * @param {Object} [options]
 * @param {String|String[]} [options.allowlist] Optional public category allowlist.
 * @returns {Object[]} Sanitized public-only rows.
 */
export function projectPublicBusinessRows(rows = [], {allowlist} = {}) {
    if (!Array.isArray(rows)) return [];

    const allowedSet = allowlist != null
        ? new Set((Array.isArray(allowlist) ? allowlist : String(allowlist).split(',')).map(item => String(item).trim()).filter(Boolean))
        : null;

    const projected = [];

    for (const raw of rows) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;

        const props      = raw.properties && typeof raw.properties === 'object' ? raw.properties : raw;
        const nodeType   = String(raw.type ?? props.type ?? '').toUpperCase();
        const nodeId     = String(raw.id ?? props.id ?? '');
        const publicFlag = 'publicFlag' in raw ? raw.publicFlag : props.publicFlag;

        if (nodeType === 'BUSINESS_GOAL' || nodeId.startsWith('business-goal-') || publicFlag !== true || props.publicFlag === false) {
            continue;
        }

        const category = String(props.metricName ?? props.category ?? props.channel ?? '').trim();
        if (!category || (allowedSet && allowedSet.size > 0 && !allowedSet.has(category))) continue;

        const cleanRow = {category, publicFlag: true};

        for (const key of PUBLIC_NUMBER_FIELDS) {
            if (typeof props[key] === 'number' && Number.isFinite(props[key])) cleanRow[key] = props[key];
        }
        if (typeof props.overdue === 'boolean') cleanRow.overdue = props.overdue;
        for (const key of PUBLIC_STRING_FIELDS) {
            if (typeof props[key] === 'string' && props[key].trim()) cleanRow[key] = props[key].trim();
        }
        if (typeof props.channel === 'string' && props.channel.trim() && props.channel.trim() !== category) {
            cleanRow.channel = props.channel.trim();
        }

        projected.push(cleanRow);
    }

    return projected;
}

/**
 * @summary Projects public rows from a reach block's `publicRows` or `ledgerRows` array.
 * @param {Object} [source] Reach block descriptor.
 * @param {String|String[]} [allowlist] Explicit category allowlist overriding `source.allowlist`.
 * @returns {Object[]}
 */
function extractPublicRows(source, allowlist) {
    const rawRows = Array.isArray(source?.publicRows)
        ? source.publicRows
        : Array.isArray(source?.ledgerRows)
            ? source.ledgerRows
            : [];

    return projectPublicBusinessRows(rawRows, {allowlist: allowlist ?? source?.allowlist});
}

/**
 * @summary Reads and validates a schema-versioned JSON file, distinguishing empty/missing paths
 * (`absent`) from unreadable, invalid-JSON, or schema-mismatched payloads (`unknown`).
 * @param {String} filePath File path to read.
 * @param {Object} options
 * @param {String} options.label Label interpolated into parse/schema error messages.
 * @param {String} options.expectedSchema Expected schema version string.
 * @param {Function} [options.getSchema] Extracts the declared schema identifier from parsed JSON.
 * @param {Function} [options.validate] Additional structural predicate on parsed JSON.
 * @returns {{status: ('absent'|'ok'|'unknown'), data: (Object|null), reason: (String|null)}}
 */
function readJsonSchemaFile(filePath, {
    label,
    expectedSchema,
    getSchema = obj => obj.schemaVersion,
    validate  = () => true
}) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        return {status: 'absent', data: null, reason: null};
    }

    let rawText;
    try {
        rawText = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        return error?.code === 'ENOENT'
            ? {status: 'absent', data: null, reason: null}
            : {status: 'unknown', data: null, reason: sanitizeReaderReason(error)};
    }

    let parsed;
    try {
        parsed = JSON.parse(rawText);
    } catch (error) {
        return {status: 'unknown', data: null, reason: `invalid ${label} JSON (${sanitizeReaderReason(error)})`};
    }

    const declaredSchema = parsed && typeof parsed === 'object' ? getSchema(parsed) : null;
    if (!parsed || typeof parsed !== 'object' || declaredSchema !== expectedSchema || !validate(parsed)) {
        return {status: 'unknown', data: null, reason: `unsupported ${label} schema: ${declaredSchema ? String(declaredSchema) : 'missing'}`};
    }

    return {status: 'ok', data: parsed, reason: null};
}

/**
 * @summary Pure scalar-path reader for the business repository's `strategy/traction/outbound-ledger.json`
 * (`outbound-ledger.v1` schema).
 *
 * Follows the `businessFocusSourcePath` optional-file contract:
 * - Empty path (`''`) or missing file (`ENOENT`) is ordinary (`{status: 'absent', rows: [], updatedAt: null, reason: null}`)
 *   and logs no error, keeping the default `PRIVATE_LEDGER_ABSENT_REASON` fallback.
 * - Unreadable JSON or a schema mismatch (`schema !== 'outbound-ledger.v1'` or non-array `rows`)
 *   returns `{status: 'unknown', rows: [], updatedAt: null, reason}` so the handoff reports why
 *   the configured source was rejected.
 *
 * @param {String} [sourcePath=''] Resolved `outboundLedgerSourcePath` leaf value.
 * @returns {{status: ('absent'|'ok'|'unknown'), rows: Object[], updatedAt: (String|null), reason: (String|null)}}
 */
export function readOutboundLedgerFile(sourcePath = '') {
    const file = readJsonSchemaFile(sourcePath, {
        label         : 'outbound ledger',
        expectedSchema: OUTBOUND_LEDGER_SCHEMA,
        getSchema     : obj => obj.schema ?? obj.schemaVersion,
        validate      : obj => Array.isArray(obj.rows)
    });

    if (file.status !== 'ok') {
        return {status: file.status, rows: [], updatedAt: null, reason: file.reason};
    }

    return {
        status   : 'ok',
        rows     : file.data.rows,
        updatedAt: typeof file.data.updatedAt === 'string' && file.data.updatedAt.trim() ? file.data.updatedAt.trim() : null,
        reason   : null
    };
}

/**
 * @summary Reads and projects public business rows from an optional `outbound-ledger.v1` file path.
 * @param {String} outboundLedgerPath Optional ledger file path.
 * @param {String|String[]} [allowlist] Optional category allowlist.
 * @returns {{publicRows: Object[], outboundReason: (String|null)}}
 */
function resolveOutboundLedger(outboundLedgerPath, allowlist) {
    const fileLedger = readOutboundLedgerFile(outboundLedgerPath);

    if (fileLedger.status === 'ok') {
        return {publicRows: projectPublicBusinessRows(fileLedger.rows, {allowlist}), outboundReason: null};
    }

    return {
        publicRows    : [],
        outboundReason: fileLedger.status === 'unknown' && fileLedger.reason
            ? sanitizeReaderReason(fileLedger.reason)
            : null
    };
}

/**
 * @summary Formats a single approved PR candidate for the *what waits for the operator's word*
 * block using only the source-owned merge-readiness projection verdict (`overview-read.md` §3 & §3a).
 * @param {Object} candidate PR candidate (`{number, repo?, url?, approvedAt?, projection?}`).
 * @returns {String} Formatted bullet line.
 */
export function formatOperatorCandidateLine(candidate = {}) {
    const number         = candidate.number != null ? `#${String(candidate.number).replace(/^#/, '')}` : '#unknown';
    const refLabel       = `${candidate.repo || ''}${number}`;
    const link           = candidate.url ? `[${refLabel}](${candidate.url})` : refLabel;
    const projection     = candidate.projection ?? {};
    const rawVerdict     = projection.verdict;
    const extractBlocker = item => typeof item === 'string' ? item : (item?.code || item?.message);
    const verdict        = rawVerdict === 'unavailable'
        ? 'unavailable'
        : rawVerdict === 'ready' || rawVerdict === 'merge-ready-observed' || projection.ready === true || projection.predicate?.strictMergeReady === true
            ? 'ready'
            : rawVerdict === 'not_ready' || rawVerdict === 'not-merge-ready' || projection.ready === false || projection.predicate?.strictMergeReady === false
                ? 'not_ready'
                : 'unavailable';

    let statusLabel;
    if (verdict === 'ready') {
        statusLabel = '`ready for the operator` (projection: ready)';
    } else if (verdict === 'not_ready') {
        const blockerList = Array.isArray(projection.reasons) && projection.reasons.length > 0
            ? projection.reasons
            : (Array.isArray(projection.blockers) ? projection.blockers.map(extractBlocker).filter(Boolean) : []);
        statusLabel = `\`approved · not ready: ${blockerList.join(', ') || projection.reason || 'checks or review requirements'}\``;
    } else {
        const missingInput = projection.missingInput || projection.reason || extractBlocker(projection.blockers?.[0]) || 'merge-readiness projection unavailable';
        statusLabel = `\`approved · readiness unverified: ${missingInput}\``;
    }

    const approvedPart = candidate.approvedAt ? ` · approved ${candidate.approvedAt}` : '';
    return `- ${link}${approvedPart} · ${statusLabel}`;
}

/**
 * @summary Executes a read-only `gh` CLI command on the host edge, falling back to
 * `/opt/homebrew/bin/gh` and `/usr/local/bin/gh` when `gh` is not on the daemon `PATH`.
 * @param {String[]} [args=[]] CLI argument vector passed to `gh`.
 * @returns {Promise<String>} Trimmed stdout string.
 */
export async function defaultExecGh(args = []) {
    let lastError = null;

    for (const bin of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
        try {
            const {stdout} = await execFileAsync(bin, args, {encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: 20_000});
            return String(stdout ?? '').trim();
        } catch (error) {
            lastError = error;
            if (error?.code !== 'ENOENT') throw error;
        }
    }

    throw lastError || new Error('gh CLI binary not found on host PATH');
}

/**
 * @summary Parses the Fleet Manager v1 journey rows and their owning Epic references from
 * `neomjs/neo-agent-institution`'s `ROADMAP.md` table without hardcoding Epic issue numbers.
 * @param {String} [roadmapMarkdown=''] Raw `ROADMAP.md` Markdown text.
 * @returns {Array<{row: Number, repo: String, number: Number, epic: String}>}
 */
export function parseRoadmapV1RowEpics(roadmapMarkdown = '') {
    if (typeof roadmapMarkdown !== 'string' || !roadmapMarkdown.trim()) return [];

    const rows = [];

    for (const line of roadmapMarkdown.split(/\r?\n/)) {
        const tableMatch = /^\|\s*(\d+)\s*\|(.*)\|\s*$/.exec(line.trim());
        if (!tableMatch) continue;

        const stateCol = tableMatch[2].split('|').map(col => col.trim()).at(-1) || '';
        const urlMatch = /https:\/\/github\.com\/([^/\s)]+\/[^/\s)]+)\/issues\/(\d+)/i.exec(stateCol)
            || /https:\/\/github\.com\/([^/\s)]+\/[^/\s)]+)\/issues\/(\d+)/i.exec(line);
        const hashMatch = !urlMatch ? /#(\d+)/.exec(stateCol) : null;
        if (!urlMatch && !hashMatch) continue;

        const repo   = urlMatch ? urlMatch[1] : INSTITUTION_REPO;
        const number = Number(urlMatch ? urlMatch[2] : hashMatch[1]);
        rows.push({
            row : Number(tableMatch[1]),
            repo,
            number,
            epic: repo === INSTITUTION_REPO ? `#${number}` : `${repo}#${number}`
        });
    }

    return rows.sort((a, b) => a.row - b.row);
}

/**
 * @summary Extracts and clamps a Markdown table field value (`| field | value |`) from a comment body.
 * @param {String} body Comment Markdown body.
 * @param {RegExp} pattern Table row regex capturing the value cell.
 * @param {String} fallback Default value when the row is absent.
 * @param {Number} maxLen Maximum length of the extracted label.
 * @param {Function} [onEmpty] Fallback builder when splitting the raw value yields an empty prefix.
 * @returns {String}
 */
function extractBindingTableField(body, pattern, fallback, maxLen, onEmpty = () => fallback) {
    const raw = pattern.exec(body)?.[1].trim().replace(/^`+|`+$/g, '').trim() ?? fallback;
    return raw.split(/[.;—]/)[0].trim().slice(0, maxLen) || onEmpty(raw);
}

/**
 * @summary Parses `view: <key> · needs love: <text>` design-sweep receipt lines and Binding table
 * metadata (`build`, `profile`) from issue comments on the views epic.
 * @param {Object[]} [comments=[]] Issue comment objects (`{body, createdAt, author, url}`).
 * @returns {Object[]} Parsed receipt objects ready for `evaluateViewReceipts`.
 */
export function parseViewsReceiptComments(comments = []) {
    if (!Array.isArray(comments)) return [];

    const receipts = [];

    for (const comment of comments) {
        const body = typeof comment?.body === 'string' ? comment.body : '';
        if (!body) continue;

        const buildClass = extractBindingTableField(body, /\|\s*build\s*\|\s*([^|\r\n]+)\|/i, 'installed', 36, normalizeBuildClass);
        const profile    = extractBindingTableField(body, /\|\s*profile(?:\s*\/\s*(?:data|scope))?\s*\|\s*([^|\r\n]+)\|/i, 'default', 32);
        const observedAt = comment.createdAt || comment.updatedAt || 'unknown';
        const seat       = comment.author?.login ? `@${String(comment.author.login).replace(/^@/, '')}` : null;
        const sourceUrl  = comment.url || null;
        const pattern    = /(?:^|\n)\s*`?view:\s*`?([a-zA-Z0-9_-]+)`?\s*·\s*needs love:\s*([^\r\n`]+)`?/gi;
        let   match;

        while ((match = pattern.exec(body)) !== null) {
            const viewKey   = match[1].trim();
            const needsLove = match[2].trim();
            if (viewKey && needsLove) {
                receipts.push({viewKey, needsLove, buildClass, profile, observedAt, seat, sourceUrl});
            }
        }
    }

    return receipts;
}

/**
 * @summary Evaluates a GitHub snapshot with an acquired, qualified family verdict and the existing readiness/hold predicates.
 * Missing family evidence stays unavailable; this reader never reconstructs it from display logins.
 * @param {Object} [pr={}] Pull request payload with `familyVerdict` from its authenticated acquisition.
 * @returns {{verdict: ('ready'|'not_ready'|'unavailable'), ready?: Boolean, reasons?: String[], missingInput?: String, approvedAt?: (String|null)}}
 */
export function evaluateCandidateMergeReadiness(pr = {}) {
    if (!pr || typeof pr !== 'object') {
        return {verdict: 'unavailable', missingInput: 'PR snapshot absent'};
    }

    const projection = pr.projection && typeof pr.projection === 'object' ? pr.projection : null;
    if (projection?.verdict === 'unavailable') return pr.projection;

    const rollup = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : null;
    if (!projection && (
        !rollup || typeof pr.state !== 'string' || typeof pr.mergeStateStatus !== 'string' ||
        !Array.isArray(pr.reviewRequests) || !Array.isArray(pr.reviews) || !Array.isArray(pr.comments)
    )) {
        return {verdict: 'unavailable', missingInput: 'merge-readiness fields incomplete'};
    }

    const crossFamilyVerdict = pr.familyVerdict;
    if (crossFamilyVerdict?.sourceState !== 'available' || crossFamilyVerdict.qualified === false ||
        ![true, false, null].includes(crossFamilyVerdict.crossFamily)) {
        return {verdict: 'unavailable', missingInput: crossFamilyVerdict?.code || 'family-verdict-unavailable'};
    }

    if (projection) return projection;

    const rollupState         = item => String(item?.conclusion || item?.state || '').toUpperCase();
    const checksGreen         = rollup.length > 0 && rollup.every(item => GREEN_CHECK_STATES.has(rollupState(item)));
    const nonRequiredFailures = rollup
        .filter(item => FAIL_CHECK_STATES.has(rollupState(item)))
        .map(item => String(item?.name || item?.context || 'check'));
    const holdVerdict         = resolveMergeHold({
        comments : pr.comments.map(c => ({login: c?.author?.login, createdAt: c?.createdAt, token: mergeHoldToken(c?.body || ''), commentId: c?.id})),
        reviews  : pr.reviews.map(r => ({login: r?.author?.login, submittedAt: r?.submittedAt, state: r?.state})),
        truncated: false
    });
    const lastApproval        = pr.reviews.filter(review => review?.state === 'APPROVED').at(-1) ?? null;

    const predicate = validateMergeReady({
        state           : pr.state,
        mergedAt        : pr.mergedAt ?? null,
        reviewDecision  : pr.reviewDecision,
        checksGreen,
        mergeStateStatus: pr.mergeStateStatus,
        reviewRequests  : pr.reviewRequests.map(req => req?.login || req?.name).filter(Boolean),
        crossFamilyVerdict,
        holdVerdict,
        approvedAtOid   : lastApproval?.commit?.oid,
        headRefOid      : pr.headRefOid,
        nonRequiredFailures
    });

    return {
        verdict   : predicate.strictMergeReady ? 'ready' : 'not_ready',
        ready     : predicate.strictMergeReady,
        reasons   : predicate.blockers,
        approvedAt: lastApproval?.submittedAt || pr.updatedAt || null
    };
}

/**
 * @summary Builds the four default host-edge GitHub block readers (`readV1Rows`,
 * `readViewsReceipts`, `readReachTraffic`, `readOperatorWord`) over an injectable `execGh`
 * runner so the host plane populates `## Focus (v1)` from live GitHub state while unit tests
 * can exercise every reader deterministically without network access.
 *
 * @param {Object} [options={}]
 * @param {Function} [options.execGh=defaultExecGh] Async `gh` CLI runner taking `args: String[]`.
 * @param {Function} [options.readReviewReadiness] Source-owned qualified readiness acquisition for {repo, prNumber}.
 * @returns {{readV1Rows: Function, readViewsReceipts: Function, readReachTraffic: Function, readOperatorWord: Function}}
 */
export function createDefaultFocusV1HostEdgeReaders({execGh = defaultExecGh, readReviewReadiness} = {}) {
    const readV1Rows = async () => {
        const rawRoadmap = await execGh(['api', `repos/${INSTITUTION_REPO}/contents/ROADMAP.md`, '--jq', '.content']);
        const trimmed    = String(rawRoadmap ?? '').trim();
        const markdown   = trimmed.startsWith('#') || trimmed.includes('| # |')
            ? trimmed
            : Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8');
        const epicSpecs  = parseRoadmapV1RowEpics(markdown);

        if (epicSpecs.length === 0) {
            return {status: 'unknown', reason: `no v1 row epics parsed from ${INSTITUTION_REPO}/ROADMAP.md`};
        }

        const rows = await Promise.all(epicSpecs.map(async spec => {
            try {
                const issue = JSON.parse(await execGh(['issue', 'view', String(spec.number), '--repo', spec.repo, '--json', 'number,body,updatedAt,url']));
                return {row: spec.row, epic: spec.epic, body: issue?.body || ''};
            } catch (error) {
                return {row: spec.row, epic: spec.epic, reason: sanitizeReaderReason(error)};
            }
        }));

        return {candidate: 'host-edge', sourceUrl: `https://github.com/${INSTITUTION_REPO}/blob/dev/ROADMAP.md`, rows};
    };

    const readViewsReceipts = async () => {
        const issue = JSON.parse(await execGh(['issue', 'view', '505', '--repo', INSTITUTION_REPO, '--json', 'number,comments,url,updatedAt']));
        return {
            candidate: 'host-edge',
            sourceUrl: issue?.url || `https://github.com/${INSTITUTION_REPO}/issues/505`,
            receipts : parseViewsReceiptComments(issue?.comments || [])
        };
    };

    const readReachTraffic = async () => {
        const [trafficResult, repoResult] = await Promise.allSettled([
            execGh(['api', 'repos/neomjs/neo/traffic/views']),
            execGh(['api', 'repos/neomjs/neo'])
        ]);

        if (trafficResult.status === 'rejected' && repoResult.status === 'rejected') {
            throw trafficResult.reason || repoResult.reason || new Error('GitHub reach query failed');
        }

        const parseFulfilled = res => res.status === 'fulfilled' && res.value ? JSON.parse(res.value) : null;
        const trafficJson    = parseFulfilled(trafficResult);
        const repoJson       = parseFulfilled(repoResult);

        return {
            candidate      : 'host-edge',
            sourceUrl      : DEFAULT_REACH_SOURCE_URL,
            falsifyingQuery: DEFAULT_REACH_QUERY,
            traffic        : trafficJson ? {views: trafficJson.count, uniques: trafficJson.uniques} : null,
            stars          : repoJson?.stargazers_count ?? null,
            forks          : repoJson?.forks_count ?? null
        };
    };

    const readOperatorWord = async () => {
        const rawSearch  = await execGh(['search', 'prs', '--owner', 'neomjs', '--state', 'open', '--review', 'approved', '--json', 'number,repository,url,updatedAt']);
        const items      = JSON.parse(rawSearch || '[]');
        const list       = Array.isArray(items) ? items.slice(0, 5) : [];
        const candidates = await Promise.all(list.map(async item => {
            const repo = item?.repository?.nameWithOwner
                || (item?.repository?.name ? `neomjs/${item.repository.name}` : 'neomjs/neo');
            const base = {repo, number: item?.number, url: item?.url || null};

            try {
                const projection = typeof readReviewReadiness === 'function'
                    ? await readReviewReadiness({repo, prNumber: item?.number})
                    : {verdict: 'unavailable', missingInput: 'family-source-unconfigured'};
                return {...base, approvedAt: projection?.approvedAt || item?.updatedAt || null, projection};
            } catch (error) {
                return {...base, approvedAt: item?.updatedAt || null, projection: {verdict: 'unavailable', missingInput: sanitizeReaderReason(error)}};
            }
        }));

        return {
            candidate      : 'host-edge',
            sourceUrl      : 'https://github.com/pulls?q=is%3Aopen+is%3Apr+org%3Aneomjs+review%3Aapproved',
            falsifyingQuery: 'gh search prs --owner neomjs --state open --review approved',
            candidates
        };
    };

    return {readV1Rows, readViewsReceipts, readReachTraffic, readOperatorWord};
}

/**
 * @summary Normalizes a single Focus (v1) block from an admitted `focus-v1-projection.v1` file,
 * preserving per-block `status: 'unknown'` and sanitized reasons.
 * @param {Object} block Raw block from the parsed projection file.
 * @param {String} fallbackReason Fallback reason when absent or unknown.
 * @returns {Object}
 */
function normalizeProjectedBlock(block, fallbackReason) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
        return {status: 'unknown', unavailable: true, reason: sanitizeReaderReason(fallbackReason)};
    }

    if (block.status === 'unknown') {
        return {...block, status: 'unknown', reason: sanitizeReaderReason(block.reason || fallbackReason)};
    }

    return {...block, status: 'ok'};
}

/**
 * @summary Assembles a normalized `reach` block with default GitHub traffic metadata, optional
 * `unavailable` marker, optional `outboundReason`, and projected `publicRows`.
 * @param {Object} options
 * @returns {Object}
 */
function buildReachBlock({
    source          = {},
    hasTraffic      = false,
    reason          = null,
    asOf,
    candidate       = 'host-edge',
    publicRows      = [],
    outboundReason  = null,
    markUnavailable = false
}) {
    return {
        status         : hasTraffic || publicRows.length > 0 ? 'ok' : 'unknown',
        ...(markUnavailable ? {unavailable: publicRows.length === 0} : {}),
        reason         : hasTraffic ? null : reason,
        asOf           : source.asOf || asOf,
        candidate      : source.candidate || candidate,
        sourceUrl      : source.sourceUrl || DEFAULT_REACH_SOURCE_URL,
        falsifyingQuery: source.falsifyingQuery || DEFAULT_REACH_QUERY,
        traffic        : hasTraffic ? source.traffic ?? null : null,
        stars          : hasTraffic ? source.stars ?? null : null,
        forks          : hasTraffic ? source.forks ?? null : null,
        ...(outboundReason ? {outboundReason} : {}),
        publicRows
    };
}

/**
 * @summary Creates the host-edge reader seam that supplies the GitHub-sourced Focus (v1) blocks
 * (`v1`, `views`, `reach`, `operatorWord`) to the synthesizer without ever passing credentials into
 * the cloud plane (Contract Ledger row 2, AC-5).
 *
 * When `useDefaultHostReaders: true` (or `execGh` is supplied), any omitted GitHub block reader
 * defaults to its host-edge `gh` implementation from `createDefaultFocusV1HostEdgeReaders`.
 * Each block reader runs independently; if a reader throws `FocusSourceUnavailable` or is omitted,
 * that block resolves to `{status: 'unknown', reason}` so the producer always writes a truthful
 * `## Focus (v1)` section.
 *
 * @param {Object} [readers={}]
 * @param {Function} [readers.readV1Rows] Async reader returning `{rows, moduleLines?, asOf?, candidate?, sourceUrl?}`.
 * @param {Function} [readers.readViewsReceipts] Async reader returning `{receipts, asOf?, candidate?, profile?, sourceUrl?}`.
 * @param {Function} [readers.readReachTraffic] Async reader returning `{traffic?, stars?, forks?, asOf?, candidate?, sourceUrl?, falsifyingQuery?}`.
 * @param {Function} [readers.readOperatorWord] Async reader returning `{candidates, asOf?, candidate?, sourceUrl?, falsifyingQuery?}`.
 * @param {Function} [readers.readPrivateLedger] Async reader returning raw ledger rows to be filtered by `projectPublicBusinessRows`.
 * @param {String}   [readers.outboundLedgerPath=''] Optional path to `strategy/traction/outbound-ledger.json` (`outbound-ledger.v1`), used when `readPrivateLedger` is omitted.
 * @param {Boolean}  [readers.useDefaultHostReaders=false] When `true`, fills omitted GitHub block readers with `createDefaultFocusV1HostEdgeReaders`.
 * @param {Function} [readers.execGh] Optional `gh` CLI runner forwarded to `createDefaultFocusV1HostEdgeReaders`.
 * @param {Function} [readers.readReviewReadiness] Qualified readiness acquisition forwarded to the default host reader.
 * @param {String}   [readers.absentReason=FOCUS_V1_READER_ABSENT_REASON] Reason recorded when a GitHub reader is absent.
 * @returns {{readFocusV1Inputs: Function}}
 */
export function createFocusV1HostEdgeReader({
    readV1Rows,
    readViewsReceipts,
    readReachTraffic,
    readOperatorWord,
    readPrivateLedger,
    outboundLedgerPath    = '',
    useDefaultHostReaders = false,
    execGh,
    readReviewReadiness,
    absentReason          = FOCUS_V1_READER_ABSENT_REASON
} = {}) {
    const defaultReaders = (useDefaultHostReaders || typeof execGh === 'function')
        ? createDefaultFocusV1HostEdgeReaders({execGh, readReviewReadiness})
        : null;

    const runBlockReader = async (fn, fallbackReason) => {
        if (typeof fn !== 'function') return {status: 'unknown', reason: fallbackReason};
        try {
            const result = await fn();
            if (!result || typeof result !== 'object') {
                return {status: 'unknown', reason: fallbackReason};
            }
            if (result.status === 'unknown') {
                return {...result, status: 'unknown', reason: sanitizeReaderReason(result.reason || fallbackReason)};
            }
            return {status: 'ok', ...result};
        } catch (error) {
            return {status: 'unknown', unavailable: Boolean(error?.unavailable), reason: sanitizeReaderReason(error)};
        }
    };

    const readFocusV1Inputs = async ({now = new Date(), allowlist} = {}) => {
        const asOf                                            = formatGoldenPathCapturedAt(now);
        const [v1, views, reachTraffic, operatorWord, ledger] = await Promise.all([
            runBlockReader(readV1Rows        ?? defaultReaders?.readV1Rows, absentReason),
            runBlockReader(readViewsReceipts ?? defaultReaders?.readViewsReceipts, absentReason),
            runBlockReader(readReachTraffic  ?? defaultReaders?.readReachTraffic, absentReason),
            runBlockReader(readOperatorWord  ?? defaultReaders?.readOperatorWord, absentReason),
            typeof readPrivateLedger === 'function'
                ? runBlockReader(readPrivateLedger, PRIVATE_LEDGER_ABSENT_REASON)
                : null
        ]);

        const {publicRows, outboundReason} = ledger
            ? {
                publicRows    : projectPublicBusinessRows(Array.isArray(ledger.rows) ? ledger.rows : [], {allowlist}),
                outboundReason: ledger.status === 'unknown' && ledger.reason && ledger.reason !== PRIVATE_LEDGER_ABSENT_REASON
                    ? sanitizeReaderReason(ledger.reason)
                    : null
            }
            : resolveOutboundLedger(outboundLedgerPath, allowlist);

        return {
            capturedAt: asOf,
            v1,
            views,
            reach     : buildReachBlock({
                source    : reachTraffic,
                hasTraffic: reachTraffic.status === 'ok',
                reason    : reachTraffic.reason || absentReason,
                asOf,
                publicRows,
                outboundReason
            }),
            operatorWord
        };
    };

    return {readFocusV1Inputs};
}

/**
 * @summary Executes the host-edge Focus (v1) block readers (`createDefaultFocusV1HostEdgeReaders`
 * unless custom block readers are injected) and returns a dated, schema-versioned
 * `focus-v1-projection.v1` payload suitable for crossing into the container plane without any
 * GitHub credential.
 * @param {Object} [options={}]
 * @param {Date|String|Number} [options.now=new Date()] Capture timestamp.
 * @param {String} [options.candidate='host-edge'] Candidate label stamped on the projection envelope.
 * @param {String|String[]} [options.allowlist] Optional public business-row category allowlist.
 * @returns {Promise<Object>} Dated `focus-v1-projection.v1` object.
 */
export async function collectFocusV1Projection({
    now       = new Date(),
    candidate = 'host-edge',
    allowlist,
    ...readerOptions
} = {}) {
    const {capturedAt, v1, views, reach, operatorWord} = await createFocusV1HostEdgeReader({
        useDefaultHostReaders: true,
        ...readerOptions
    }).readFocusV1Inputs({now, allowlist});

    return {schemaVersion: FOCUS_V1_PROJECTION_SCHEMA, capturedAt, candidate, v1, views, reach, operatorWord};
}

/**
 * @summary Atomically writes a validated `focus-v1-projection.v1` payload to `projectionPath` so
 * container-plane consumers never observe a partially written file.
 * @param {Object} options
 * @param {String} options.projectionPath Destination file path.
 * @param {Object} options.projection Dated `focus-v1-projection.v1` object.
 * @returns {{projectionPath: String, projection: Object}}
 */
export function writeFocusV1Projection({projectionPath, projection} = {}) {
    if (typeof projectionPath !== 'string' || !projectionPath.trim()) {
        throw new Error('writeFocusV1Projection requires a non-empty projectionPath');
    }
    if (!projection || typeof projection !== 'object' || projection.schemaVersion !== FOCUS_V1_PROJECTION_SCHEMA) {
        throw new Error(`writeFocusV1Projection requires a ${FOCUS_V1_PROJECTION_SCHEMA} payload`);
    }

    return {
        projectionPath: writeFileAtomicSync(projectionPath, `${JSON.stringify(projection, null, 2)}\n`, {mode: 0o644}),
        projection
    };
}

/**
 * @summary Host-edge convenience runner that collects the Focus (v1) dated projection via `gh` and
 * writes it atomically to `projectionPath`.
 * @param {Object} [options={}]
 * @param {String} options.projectionPath Destination file path for the dated projection JSON.
 * @returns {Promise<{projectionPath: String, projection: Object}>}
 */
export async function collectAndWriteFocusV1Projection({projectionPath, ...options} = {}) {
    return writeFocusV1Projection({projectionPath, projection: await collectFocusV1Projection(options)});
}

/**
 * @summary Creates the container-plane Focus (v1) projection reader that consumes the admitted
 * `focus-v1-projection.v1` JSON file written by the host edge without spawning `gh` or holding any
 * GitHub credential inside the container plane.
 *
 * When `projectionPath` is unconfigured, missing on disk, unreadable JSON, or carries an
 * unsupported `schemaVersion`, all four blocks degrade cleanly to `status: 'unknown'` with an
 * explicit single-line `reason`.
 *
 * @param {Object} [options={}]
 * @param {String} [options.projectionPath] Path to the admitted `focus-v1-projection.v1` JSON file.
 * @param {String} [options.outboundLedgerPath=''] Optional path to `strategy/traction/outbound-ledger.json` (`outbound-ledger.v1`).
 * @param {String} [options.absentReason=FOCUS_V1_PROJECTION_ABSENT_REASON] Reason recorded when the projection file is absent.
 * @returns {{readFocusV1Inputs: Function}}
 */
export function createFocusV1ProjectionReader({
    projectionPath,
    outboundLedgerPath = '',
    absentReason       = FOCUS_V1_READER_ABSENT_REASON
} = {}) {
    const buildUnavailableInputs = (asOf, reason, allowlist) => {
        const cleanReason                  = sanitizeReaderReason(reason || absentReason);
        const {publicRows, outboundReason} = resolveOutboundLedger(outboundLedgerPath, allowlist);
        const unavailableBlock             = () => ({status: 'unknown', unavailable: true, reason: cleanReason});

        return {
            capturedAt  : asOf,
            v1          : unavailableBlock(),
            views       : unavailableBlock(),
            reach       : buildReachBlock({reason: cleanReason, asOf, publicRows, outboundReason, markUnavailable: true}),
            operatorWord: unavailableBlock()
        };
    };

    const readFocusV1Inputs = async ({now = new Date(), allowlist} = {}) => {
        const fallbackAsOf = formatGoldenPathCapturedAt(now);
        const file         = readJsonSchemaFile(projectionPath, {
            label         : 'Focus (v1) projection',
            expectedSchema: FOCUS_V1_PROJECTION_SCHEMA
        });

        if (file.status !== 'ok') {
            return buildUnavailableInputs(fallbackAsOf, file.status === 'absent' ? absentReason : file.reason, allowlist);
        }

        const parsed     = file.data;
        const capturedAt = typeof parsed.capturedAt === 'string' && parsed.capturedAt.trim()
            ? formatGoldenPathCapturedAt(parsed.capturedAt)
            : fallbackAsOf;
        const rawReach       = parsed.reach && typeof parsed.reach === 'object' ? parsed.reach : {};
        const effectiveAllow = allowlist ?? rawReach.allowlist;
        let   publicRows     = extractPublicRows(rawReach, effectiveAllow);
        let   outboundReason = rawReach.outboundReason ? sanitizeReaderReason(rawReach.outboundReason) : null;

        if (publicRows.length === 0) {
            const fallbackLedger = resolveOutboundLedger(outboundLedgerPath, effectiveAllow);
            if (fallbackLedger.publicRows.length > 0) publicRows = fallbackLedger.publicRows;
            if (!outboundReason && fallbackLedger.outboundReason) outboundReason = fallbackLedger.outboundReason;
        }

        const hasTraffic = rawReach.status !== 'unknown' && (
            rawReach.traffic != null || rawReach.stars != null || rawReach.forks != null
        );

        return {
            capturedAt,
            v1   : normalizeProjectedBlock(parsed.v1, absentReason),
            views: normalizeProjectedBlock(parsed.views, absentReason),
            reach: buildReachBlock({
                source   : rawReach,
                hasTraffic,
                reason   : sanitizeReaderReason(rawReach.reason || absentReason),
                asOf     : capturedAt,
                candidate: parsed.candidate || 'host-edge',
                publicRows,
                outboundReason
            }),
            operatorWord: normalizeProjectedBlock(parsed.operatorWord, absentReason)
        };
    };

    return {readFocusV1Inputs};
}

/**
 * @summary Truncates a string to `maxChars` characters, appending `'…'` when shortened.
 * @param {String} text Input string.
 * @param {Number} maxChars Maximum character count.
 * @returns {String}
 */
function truncateText(text, maxChars) {
    const str = String(text ?? '').trim();
    if (!Number.isFinite(maxChars) || str.length <= maxChars) return str;
    return maxChars <= 1 ? '…' : `${str.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * @summary Compacts a verbose `Row state:` line to fit within `maxChars` while preserving the
 * steward's exact `stateWord` segment so a compacted line never hides whether a row is `ready`,
 * `passed with gaps`, `failed`, `unknown`, or `passed`.
 * @param {String} rawLine Verbatim `Row state: ...` line.
 * @param {String} stateWord Extracted steward state word/phrase.
 * @param {Number} maxChars Maximum character budget for `rawLine`.
 * @returns {String}
 */
function compactRowStateLine(rawLine, stateWord, maxChars) {
    const str = String(rawLine ?? '').trim();
    if (!Number.isFinite(maxChars) || str.length <= maxChars) return str;
    if (!/^Row state:\s*/i.test(str)) return truncateText(str, maxChars);

    const segments = str.replace(/^Row state:\s*/i, '').trim().split(/\s*·\s*/);
    const stateIdx = segments.findIndex(seg => matchesStatePhrase(cleanRowStateSegment(seg), stateWord));

    if (stateIdx > 0) {
        const stateSeg    = segments[stateIdx].trim();
        const afterText   = segments.slice(stateIdx + 1).join(' · ').trim();
        const beforeParts = segments.slice(0, stateIdx);
        // Drop redundant leading `row N` segment during compaction since `- row N (#epic):` already precedes `Row state:`
        const stewardParts = beforeParts.length > 1 && /^row\s+\d+$/i.test(beforeParts[0].trim())
            ? beforeParts.slice(1)
            : beforeParts;
        const stewardRaw    = stewardParts.join(' · ').trim();
        const stewardBudget = Math.max(0, Math.floor((maxChars - 14 - stateSeg.length) * 0.45));
        const stewardShort  = stewardBudget >= 6 ? truncateText(stewardRaw, stewardBudget) : '';
        const prefix        = stewardShort ? `Row state: ${stewardShort} · ${stateSeg}` : `Row state: ${stateSeg}`;

        if (!afterText || prefix.length + 3 >= maxChars) {
            return prefix.length <= maxChars ? prefix : truncateText(`Row state: ${stateSeg}`, maxChars);
        }

        return `${prefix} · ${truncateText(afterText, maxChars - prefix.length - 3)}`;
    }

    return truncateText(str, maxChars);
}

/**
 * @summary Formats a signed numeric delta with explicit leading `+` for non-negative values.
 * @param {Number} value Numeric delta.
 * @returns {String}
 */
const formatSignedDelta = value => `${value >= 0 ? '+' : ''}${value}`;

/**
 * @summary Formats a scalar or `{count, delta}` reach metric (`stars` / `forks`).
 * @param {String} label Metric label.
 * @param {Number|Object} metric Raw number or `{count, delta}` object.
 * @returns {String}
 */
function formatCountMetric(label, metric) {
    const count = typeof metric === 'object' ? metric.count : metric;
    const delta = typeof metric === 'object' && metric.delta != null ? ` (${formatSignedDelta(metric.delta)})` : '';
    return `${label}: ${count}${delta}`;
}

/**
 * @summary Renders the `## Focus (v1)` handoff section with its `focus.v1` version marker, two
 * opening answer lines, and four bounded blocks (*v1*, *views*, *reach and outbound*, *what waits
 * for the operator's word*), guaranteed `<= 2,000` UTF-8 bytes (AC-1, AC-2, AC-3, AC-5).
 *
 * When called with no inputs (or when all inputs are absent on the cloud plane), the section is
 * still emitted with `unknown` and the explicit boundary reason on each block.
 *
 * @param {Object} [options={}]
 * @param {Date|String|Number} [options.capturedAt=new Date()] Section capture timestamp.
 * @param {String} [options.candidate='unscoped'] Default candidate or profile label.
 * @param {Object} [options.v1] Block 1 input (`{status?, reason?, rows?, moduleLines?, asOf?, candidate?, sourceUrl?}`).
 * @param {Object} [options.views] Block 2 input (`{status?, reason?, receipts?, viewKeys?, asOf?, candidate?, profile?, sourceUrl?}`).
 * @param {Object} [options.reach] Block 3 input (`{status?, reason?, traffic?, stars?, forks?, ledgerRows?, publicRows?, allowlist?, asOf?, candidate?, sourceUrl?, falsifyingQuery?}`).
 * @param {Object} [options.operatorWord] Block 4 input (`{status?, reason?, candidates?, asOf?, candidate?, sourceUrl?, falsifyingQuery?}`).
 * @param {Number} [options.maxBytes=FOCUS_V1_MAX_BYTES] Hard UTF-8 byte ceiling.
 * @returns {String} Complete `## Focus (v1)` Markdown section ending in `\n\n`.
 */
export function renderFocusV1Section({
    capturedAt = new Date(),
    candidate  = 'unscoped',
    v1,
    views,
    reach,
    operatorWord,
    maxBytes   = FOCUS_V1_MAX_BYTES
} = {}) {
    const defaultAsOf = formatGoldenPathCapturedAt(capturedAt);
    const blockHeader = (title, block, defaultSource, fallbackCandidate = candidate) => [
        `### ${title}`,
        `as of ${block?.asOf || defaultAsOf} · candidate: ${block?.candidate || fallbackCandidate} · source: ${block?.sourceUrl || defaultSource}`
    ];

    const v1Summary = v1 && v1.status !== 'unknown' && Array.isArray(v1.rows) && v1.rows.length > 0
        ? summarizeV1Rows(v1.rows)
        : null;
    const v1Reason  = sanitizeReaderReason(v1?.reason || FOCUS_V1_READER_ABSENT_REASON);
    const viewsEval = views && views.status !== 'unknown' && Array.isArray(views.receipts)
        ? evaluateViewReceipts(views.receipts, {viewKeys: views.viewKeys || FOCUS_V1_VIEW_KEYS})
        : null;
    const viewsReason = sanitizeReaderReason(views?.reason || FOCUS_V1_READER_ABSENT_REASON);

    const v1AnswerLine = v1Summary
        ? `v1: ${v1Summary.passed} of ${v1Summary.total} rows passed · ready ${v1Summary.ready} · unknown ${v1Summary.unknown} · failed ${v1Summary.failed} · missing: ${v1Summary.missing.length > 0 ? v1Summary.missing.join(', ') : 'none'}`
        : `v1: 0 of 5 rows passed · ready 0 · unknown 5 · failed 0 · missing: all (${v1Reason})`;

    const viewsAnswerLine = viewsEval && views.receipts.length > 0
        ? `views: swept ${viewsEval.swept} · needing love ${viewsEval.needingLove} · unassessed: ${viewsEval.unassessed.length > 0 ? viewsEval.unassessed.join(', ') : 'none'}`
        : viewsEval && views.receipts.length === 0
            ? `views: swept 0 · needing love 0 · unassessed: ${viewsEval.unassessed.join(', ')} (no receipt on #505)`
            : `views: swept 0 · needing love unknown · unassessed: ${FOCUS_V1_VIEW_KEYS.join(', ')} (${viewsReason})`;

    const buildV1Lines = (rowCharCap = Infinity, includeModules = true) => {
        const lines = blockHeader('v1', v1, `${INSTITUTION_REPO}/ROADMAP.md`);

        if (v1Summary) {
            for (const row of v1Summary.normalizedRows) {
                lines.push(`- row ${row.row}${row.epic ? ` (${row.epic})` : ''}: ${compactRowStateLine(row.rawLine, row.stateWord, rowCharCap)}`);
            }
            if (includeModules && Array.isArray(v1.moduleLines)) {
                for (const modLine of v1.moduleLines.slice(0, 3)) {
                    lines.push(`- module: ${truncateText(String(modLine).trim(), rowCharCap)}`);
                }
            }
        } else {
            lines.push(`- status: unknown (${v1Reason})`);
        }

        return lines;
    };

    const buildViewsLines = ({viewCharCap = Infinity, includeNewerSource = true, compactMeta = false, viewCountCap = Infinity} = {}) => {
        const lines = blockHeader('views', views, `${INSTITUTION_REPO}#505`, views?.profile || candidate);

        if (!viewsEval) {
            lines.push(`- status: unknown (${viewsReason})`);
            return lines;
        }
        if (views.receipts.length === 0) {
            lines.push(`- views: none yet (no receipt on #505) · unassessed: ${viewsEval.unassessed.join(', ')}`);
            return lines;
        }

        let renderedNeedsLoveCount = 0;
        for (const [key, entry] of Object.entries(viewsEval.byKey)) {
            if (!entry.governing || entry.status !== 'needs-love') continue;
            if (renderedNeedsLoveCount >= viewCountCap) break;
            renderedNeedsLoveCount++;

            const gov        = entry.governing;
            const seatPart   = gov.seat ? ` · ${gov.seat}` : '';
            const leavesPart = gov.openDesignLeaves.length > 0 ? ` · leaves: ${gov.openDesignLeaves.join(',')}` : '';
            const metaText   = compactMeta === 'minimal'
                ? `${gov.buildClass} · ${String(gov.observedAt).slice(0, 10)}`
                : compactMeta
                    ? `${truncateText(gov.buildLabel, 24)} · ${String(gov.observedAt).slice(0, 10)}${seatPart}`
                    : `${gov.buildLabel} · ${gov.profile} · ${gov.observedAt}${seatPart}${leavesPart}`;

            lines.push(`- \`${key}\`: needs love: ${truncateText(gov.needsLove, viewCharCap)} (${metaText})`);
            if (includeNewerSource && entry.newerSourceLine) {
                const src = entry.newerSourceLine;
                lines.push(`  - ↳ source ${src.observedAt} · needs love: ${truncateText(src.needsLove, viewCharCap)} (does not resolve installed line)`);
            }
        }
        if (renderedNeedsLoveCount === 0) {
            lines.push(`- needing love: none observed (${viewsEval.swept} swept)`);
        }

        return lines;
    };

    const reachQuery     = reach?.falsifyingQuery || DEFAULT_REACH_QUERY;
    const publicRows     = extractPublicRows(reach);
    const hasTrafficData = reach && reach.status !== 'unknown' && (reach.traffic || reach.stars != null || reach.forks != null);

    const buildReachLines = (compactOutbound = false) => {
        const lines     = blockHeader('reach and outbound', reach, 'neomjs/neo/graphs/traffic');
        const queryPart = compactOutbound === 'minimal' ? '' : ` · falsifyingQuery: \`${reachQuery}\``;

        if (hasTrafficData) {
            const parts = [];
            if (reach.traffic && typeof reach.traffic === 'object') {
                const viewsCount = reach.traffic.views ?? reach.traffic.count ?? 'unknown';
                const uniques    = reach.traffic.uniques ?? 'unknown';
                const deltaViews = reach.traffic.delta != null ? ` (${formatSignedDelta(reach.traffic.delta)})` : '';
                parts.push(`traffic 14d: ${viewsCount} views${deltaViews}, ${uniques} uniques`);
            }
            if (reach.stars != null) parts.push(formatCountMetric('stars', reach.stars));
            if (reach.forks != null) parts.push(formatCountMetric('forks', reach.forks));
            lines.push(`- ${parts.join(' · ')}${queryPart}`);
        } else {
            lines.push(`- github reach: unknown (${sanitizeReaderReason(reach?.reason || FOCUS_V1_READER_ABSENT_REASON)})${queryPart}`);
        }

        if (publicRows.length > 0) {
            for (const row of publicRows.slice(0, FOCUS_V1_OUTBOUND_MAX_ROWS)) {
                const details = [
                    compactOutbound !== 'minimal' && row.channel && `channel: ${row.channel}`,
                    row.value !== undefined                      && `value: ${row.value}`,
                    row.delta !== undefined                      && `delta: ${formatSignedDelta(row.delta)}`,
                    row.count !== undefined                      && `count: ${row.count}`,
                    row.lastPostAt                               && `last post: ${row.lastPostAt}`,
                    !compactOutbound && row.lastInteractionAt    && `last interaction: ${row.lastInteractionAt}`,
                    row.repliesWaiting !== undefined             && `${compactOutbound === 'minimal' ? 'replies' : 'replies waiting'}: ${row.repliesWaiting}`,
                    row.overdue !== undefined                    && `overdue: ${row.overdue ? 'yes' : 'no'}`,
                    row.lastPublishDate                          && `last publish: ${row.lastPublishDate}`,
                    compactOutbound !== 'minimal' && row.cadence && `cadence: ${row.cadence}`,
                    !compactOutbound && row.falsifyingQuery      && `falsifyingQuery: \`${row.falsifyingQuery}\``
                ].filter(Boolean);
                lines.push(`- outbound \`${row.category}\`: ${details.join(' · ')}`);
            }
        } else {
            lines.push(`- outbound ledger: unknown (${sanitizeReaderReason(reach?.outboundReason || PRIVATE_LEDGER_ABSENT_REASON)})`);
        }

        return lines;
    };

    const opQuery     = operatorWord?.falsifyingQuery || 'gh search prs --owner neomjs --state open --review approved';
    const opAvailable = operatorWord && operatorWord.status !== 'unknown' && Array.isArray(operatorWord.candidates);

    const buildOpLines = (prCap = 5, compactOp = false) => {
        const lines     = blockHeader("what waits for the operator's word", operatorWord, 'org:neomjs is:open is:pr review:approved');
        const queryPart = compactOp === 'minimal' ? '' : ` · falsifyingQuery: \`${opQuery}\``;

        if (opAvailable) {
            lines.push(`- approved open PRs (${operatorWord.candidates.length})${queryPart}`);
            for (const item of operatorWord.candidates.slice(0, prCap)) {
                lines.push(formatOperatorCandidateLine(item));
            }
        } else {
            lines.push(`- status: unknown (${sanitizeReaderReason(operatorWord?.reason || FOCUS_V1_READER_ABSENT_REASON)})${queryPart}`);
        }
        lines.push('- decisions outside pull requests: not covered by this read');

        return lines;
    };

    const renderWithStep = ({
        v1CharCap          = Infinity,
        viewCharCap        = Infinity,
        includeNewerSource = true,
        opPrCap            = 5,
        compactMeta        = false,
        compactOutbound    = false,
        includeModules     = true,
        viewCountCap       = Infinity
    } = {}) => [
        FOCUS_V1_HEADING,
        '',
        `<!-- ${FOCUS_V1_MARKER} · captured: ${defaultAsOf} -->`,
        '',
        v1AnswerLine,
        viewsAnswerLine,
        '',
        ...buildV1Lines(v1CharCap, includeModules),
        '',
        ...buildViewsLines({viewCharCap, includeNewerSource, compactMeta, viewCountCap}),
        '',
        ...buildReachLines(compactOutbound),
        '',
        ...buildOpLines(opPrCap, compactOutbound),
        ''
    ].join('\n') + '\n';

    let rendered = renderWithStep();

    // Enforce the <= 2,000-byte ceiling by compacting verbose v1 Row state prose and per-view
    // needs-love prose BEFORE dropping any needing-love view key, so all 5 v1 rows and all
    // needing-love views remain visible within the 2,000-byte budget.
    if (Buffer.byteLength(rendered, 'utf8') > maxBytes) {
        for (const step of FOCUS_V1_COMPACTION_STEPS) {
            rendered = renderWithStep(step);
            if (Buffer.byteLength(rendered, 'utf8') <= maxBytes) break;
        }

        for (let viewCountCap = viewsEval ? viewsEval.needingLove - 1 : 0;
            Buffer.byteLength(rendered, 'utf8') > maxBytes && viewCountCap >= 1;
            viewCountCap--) {
            rendered = renderWithStep({
                v1CharCap         : 52,
                viewCharCap       : 26,
                includeNewerSource: false,
                opPrCap           : 0,
                compactMeta       : 'minimal',
                compactOutbound   : 'minimal',
                includeModules    : false,
                viewCountCap
            });
        }
    }

    return rendered;
}
