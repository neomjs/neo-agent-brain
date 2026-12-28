import fs                    from 'node:fs';
import path                  from 'node:path';
import {parseQuotaReset}     from '../../../daemons/wake/hardQuotaEvidence.mjs';
import {writeFileAtomicSync} from '../../shared/atomicFileWrite.mjs';

const
    DIR_MODE                 = 0o700,
    FILE_MODE                = 0o600,
    DAILY_FILE_NAME          = 'daily.jsonl',
    DATE_PATTERN             = /^\d{4}-\d{2}-\d{2}$/,
    SAFE_AGENT_ID_PATTERN    = /^[A-Za-z0-9._@-]+$/,
    ACP_LIMIT_ERROR_PATTERN  = /\b(?:(?:usage|rate|plan|weekly|five[- ]hour|daily|monthly|subscription|token|credit|spending)[\s_-]+limit|quota[\s_-]+(?:exceeded|exhausted|reached)|limit[\s_-]+(?:reached|exceeded|exhausted)|out of credits|insufficient quota|hit your (?:usage |plan |weekly |five[- ]hour )?limit)\b/i,
    RESET_SUFFIX_PATTERN     = /(?:try again (?:at|after)|resets?(?: at| on)?|available (?:at|after)|until)\s+([^\n]+)/i,
    RELATIVE_RESET_PATTERN   = /\b(?:try again|retry|resets?|wait)\s+in\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i,
    MAX_RECORDED_IDS_PER_DAY = 5000;

/**
 * @summary Canonical honest display label when an ACP agent reports no value for a metric.
 * @type {String}
 */
export const NOT_REPORTED = 'not reported';

/**
 * @summary Checks whether `value` is a finite non-negative number.
 * @param {*} value
 * @returns {Boolean}
 * @private
 */
function isNonNegativeFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * @summary Coerces a timestamp input into a valid UTC ISO string.
 * @param {String|Date|Number|null|undefined} value
 * @returns {String}
 */
export function toIsoTimestamp(value) {
    const date = value == null ? new Date() : (value instanceof Date ? value : new Date(value));

    if (Number.isNaN(date.getTime())) {
        return new Date().toISOString()
    }

    return date.toISOString()
}

/**
 * @summary Extracts the UTC calendar date (`YYYY-MM-DD`) for an ISO/Date/epoch timestamp.
 * @param {String|Date|Number} value
 * @returns {String}
 */
export function utcDayKey(value) {
    return toIsoTimestamp(value).slice(0, 10)
}

/**
 * @summary Ensures a seat's usage folder exists with owner-only permissions (`0o700`).
 * @param {String} dir
 * @returns {String}
 */
export function ensureUsageDir(dir) {
    fs.mkdirSync(dir, {mode: DIR_MODE, recursive: true});

    try {
        fs.chmodSync(dir, DIR_MODE)
    } catch {
        // Best-effort on filesystems without POSIX modes
    }

    return dir
}

/**
 * @summary Resolves the daily JSONL ledger file path inside a seat's usage folder.
 * @param {String} dir
 * @returns {String}
 */
export function usageLedgerPath(dir) {
    return path.join(dir, DAILY_FILE_NAME)
}

/**
 * @summary Normalizes an ACP `usage_update` context fill payload (`used`, `size`), supporting
 * patch semantics where an agent sends only the changed field.
 * @param {Object|null|undefined} raw
 * @param {Object|null}           [previous=null]
 * @param {String}                [observedAt=new Date().toISOString()]
 * @returns {{observedAt: String, percentUsed: Number, size: Number, used: Number}|null}
 */
export function normalizeContextUpdate(raw, previous = null, observedAt = new Date().toISOString()) {
    if (!raw || typeof raw !== 'object') return null;

    const
        hasUsed = Object.hasOwn(raw, 'used') || Object.hasOwn(raw, 'contextUsed'),
        hasSize = Object.hasOwn(raw, 'size') || Object.hasOwn(raw, 'contextSize');

    if (!hasUsed && !hasSize) return null;

    const
        rawUsed = Object.hasOwn(raw, 'used') ? raw.used : raw.contextUsed,
        rawSize = Object.hasOwn(raw, 'size') ? raw.size : raw.contextSize;

    if (rawUsed === null || rawSize === null) return null;

    const
        used = hasUsed ? Number(rawUsed) : (previous ? previous.used : NaN),
        size = hasSize ? Number(rawSize) : (previous ? previous.size : NaN);

    if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size <= 0) {
        return null
    }

    return {
        observedAt : toIsoTimestamp(observedAt),
        percentUsed: Math.min(100, Math.round((used / size) * 1000) / 10),
        size,
        used
    }
}

/**
 * @summary Normalizes an ACP cumulative session cost object `{amount, currency}`.
 * @param {Object|null|undefined} raw
 * @returns {{amount: Number, currency: String}|null}
 */
export function normalizeCostUpdate(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const
        amount   = Number(raw.amount),
        currency = typeof raw.currency === 'string' ? raw.currency.trim() : '';

    if (!Number.isFinite(amount) || amount < 0 || !currency) return null;

    return {
        amount,
        currency: /^[a-zA-Z]{3}$/.test(currency) ? currency.toUpperCase() : currency
    }
}

/**
 * @summary Normalizes per-turn token metrics reported by an ACP agent (`PromptResponse.usage` or
 * explicit token counters). Never estimates or invents token counts from message text.
 * @param {Object|null|undefined} raw
 * @returns {{cachedRead: Number|null, cachedWrite: Number|null, input: Number|null, output: Number|null, thought: Number|null, total: Number|null}|null}
 */
export function normalizeTurnTokens(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const pick = (...keys) => {
        for (const key of keys) {
            if (Object.hasOwn(raw, key) && raw[key] !== null && raw[key] !== undefined) {
                const value = Number(raw[key]);

                if (Number.isFinite(value) && value >= 0) return value
            }
        }

        return null
    };

    const
        input       = pick('inputTokens', 'input_tokens', 'input'),
        output      = pick('outputTokens', 'output_tokens', 'output'),
        cachedRead  = pick('cachedReadTokens', 'cacheReadInputTokens', 'cache_read_input_tokens', 'cachedRead'),
        cachedWrite = pick('cachedWriteTokens', 'cacheCreationInputTokens', 'cache_creation_input_tokens', 'cachedWrite'),
        thought     = pick('thoughtTokens', 'reasoningTokens', 'thought'),
        explicitTot = pick('totalTokens', 'total_tokens', 'total');

    if (input === null && output === null && cachedRead === null && cachedWrite === null && thought === null && explicitTot === null) {
        return null
    }

    const total = explicitTot !== null
        ? explicitTot
        : (input !== null || output !== null
            ? (input ?? 0) + (output ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0) + (thought ?? 0)
            : null);

    return {cachedRead, cachedWrite, input, output, thought, total}
}

/**
 * @summary Computes the non-negative incremental cost delta for one session watermark map.
 * A falling cumulative cost in the same currency contributes `0` (never negative) and resets the
 * watermark to the lower baseline; a currency switch tracks each currency independently so prior
 * spend in another currency is preserved intact.
 * @param {Object<String, Number>} watermarks Mutable per-session currency-to-cumulative-amount map.
 * @param {{amount: Number, currency: String}|null} nextCost
 * @returns {{amount: Number, currency: String}|null}
 */
export function computeCostDelta(watermarks, nextCost) {
    if (!nextCost) return null;

    const
        {amount, currency} = nextCost,
        hasPrevious        = Object.hasOwn(watermarks, currency) && isNonNegativeFinite(watermarks[currency]),
        previous           = hasPrevious ? watermarks[currency] : 0;

    let delta = 0;

    if (!hasPrevious) {
        delta = amount
    } else if (amount >= previous) {
        delta = Math.max(0, amount - previous)
    } else {
        delta = 0
    }

    watermarks[currency] = amount;

    return {
        amount  : Number(delta.toFixed(9)),
        currency
    }
}

/**
 * @summary Parses an explicit reset instant (ISO, calendar/time suffix via `parseQuotaReset`, or
 * explicit relative duration) from a limit error payload or message.
 * @param {Object} options
 * @param {String|null}          [options.message=null]
 * @param {String|Date|Number}   [options.observedAt]
 * @param {String|Number|null}   [options.structuredReset=null]
 * @param {String|null}          [options.timeZone=null]
 * @returns {String|null} Future UTC ISO instant or `null`.
 */
export function parseAcpLimitReset({message = null, observedAt = new Date(), structuredReset = null, timeZone = null} = {}) {
    const nowMs = Date.parse(toIsoTimestamp(observedAt));

    if (!Number.isFinite(nowMs)) return null;

    if (structuredReset !== null && structuredReset !== undefined) {
        const parsed = typeof structuredReset === 'number'
            ? structuredReset
            : (typeof structuredReset === 'string' ? Date.parse(structuredReset) : NaN);

        if (Number.isFinite(parsed) && parsed > nowMs) {
            return new Date(parsed).toISOString()
        }
    }

    if (typeof message !== 'string' || !message.trim()) return null;

    const suffix = RESET_SUFFIX_PATTERN.exec(message.trim())?.[1];

    if (suffix) {
        const parsed = parseQuotaReset(suffix, {observedAt: new Date(nowMs), timeZone});

        if (parsed) return parsed
    }

    const relative = RELATIVE_RESET_PATTERN.exec(message);

    if (relative) {
        const
            amount = Number(relative[1]),
            unit   = relative[2].toLowerCase(),
            factor = unit.startsWith('h') ? 3600000 : unit.startsWith('m') ? 60000 : 1000;

        if (Number.isFinite(amount) && amount > 0) {
            return new Date(nowMs + Math.round(amount * factor)).toISOString()
        }
    }

    return null
}

/**
 * @summary Detects whether an ACP turn outcome (`stopReason === 'max_tokens'` or an error naming a
 * usage/plan/rate/quota limit) puts the seat into the `seat-quota` throttle state, extracting any
 * named reset timestamp.
 * @param {Object} options
 * @param {*}                  [options.error=null]
 * @param {String|Date|Number} [options.observedAt]
 * @param {String|null}        [options.stopReason=null]
 * @param {String|null}        [options.timeZone=null]
 * @returns {{capacity: Object, limited: Boolean, reason: String, resetsAt: String|null}|null}
 */
export function detectAcpLimitSignal({error = null, errorData = null, observedAt = new Date(), stopReason = null, timeZone = null} = {}) {
    const
        iso             = toIsoTimestamp(observedAt),
        message         = typeof error === 'string' ? error : (typeof error?.message === 'string' ? error.message : null),
        structuredReset = (error && typeof error === 'object'
            ? (error.resetsAt ?? error.resetAt ?? error.data?.resetsAt ?? error.data?.resetAt ?? null)
            : null) ?? (errorData && typeof errorData === 'object'
            ? (errorData.resetsAt ?? errorData.resetAt ?? null)
            : null),
        isMaxTokens     = stopReason === 'max_tokens',
        isLimitError    = Boolean(message && ACP_LIMIT_ERROR_PATTERN.test(message));

    if (!isMaxTokens && !isLimitError) return null;

    const resetsAt = parseAcpLimitReset({message, observedAt: iso, structuredReset, timeZone});

    return {
        capacity: {
            observedAt: iso,
            source    : 'acp',
            windows   : [{
                kind       : 'seat-quota',
                percentUsed: 100,
                ...(resetsAt ? {resetsAt} : {})
            }]
        },
        limited : true,
        reason  : isMaxTokens ? 'max_tokens' : 'limit-error',
        resetsAt
    }
}

/**
 * @summary Formats honest human-readable display strings for a daily or live usage view, rendering
 * `'not reported'` whenever an agent supplied no measurement for that metric.
 * @param {Object|null} [entry=null]
 * @returns {{context: String, cost: String, tokens: String}}
 */
export function formatUsageDisplay(entry = null) {
    const
        context = entry?.context && Number.isFinite(entry.context.used) && Number.isFinite(entry.context.size) && entry.context.size > 0
            ? `${entry.context.used} / ${entry.context.size} (${entry.context.percentUsed}%)`
            : NOT_REPORTED,
        costEntries = entry?.cost && typeof entry.cost === 'object'
            ? Object.entries(entry.cost).filter(([, amount]) => isNonNegativeFinite(amount))
            : [],
        cost = costEntries.length
            ? costEntries
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([currency, amount]) => `${Number(amount.toFixed(6))} ${currency}`)
                .join(', ')
            : NOT_REPORTED,
        tokensObj = entry?.tokens && typeof entry.tokens === 'object' ? entry.tokens : null,
        total     = tokensObj && isNonNegativeFinite(tokensObj.total)
            ? tokensObj.total
            : (tokensObj && (isNonNegativeFinite(tokensObj.input) || isNonNegativeFinite(tokensObj.output))
                ? (tokensObj.input ?? 0) + (tokensObj.output ?? 0)
                : null),
        tokens = total !== null ? String(total) : NOT_REPORTED;

    return {context, cost, tokens}
}

/**
 * @summary Builds a clean empty daily ledger row for one seat and UTC date.
 * @param {String|null} agentId
 * @param {String}      date
 * @returns {Object}
 */
export function createEmptyDayRow(agentId, date) {
    return {
        agentId              : agentId ?? null,
        context              : null,
        cost                 : null,
        date,
        recordedTurnIds      : [],
        sessionCostWatermarks: null,
        tokens               : null,
        turns                : 0,
        updatedAt            : null,
        wallClockMs          : 0
    }
}

/**
 * @summary Adds normalized per-turn token counts into a daily token accumulator without inventing
 * absent fields.
 * @param {Object|null} current
 * @param {Object|null} delta
 * @returns {Object|null}
 */
export function mergeDailyTokens(current, delta) {
    if (!delta) return current ?? null;

    const base = current
        ? {...current}
        : {cachedRead: null, cachedWrite: null, input: null, output: null, thought: null, total: null};

    for (const key of ['input', 'output', 'cachedRead', 'cachedWrite', 'thought', 'total']) {
        if (isNonNegativeFinite(delta[key])) {
            base[key] = (base[key] ?? 0) + delta[key]
        }
    }

    return base
}

/**
 * @summary Adds a non-negative currency cost delta into a daily per-currency cost map.
 * @param {Object<String, Number>|null} current
 * @param {{amount: Number, currency: String}|null} delta
 * @returns {Object<String, Number>|null}
 */
export function mergeDailyCost(current, delta) {
    if (!delta || !isNonNegativeFinite(delta.amount) || !delta.currency) {
        return current ?? null
    }

    const next = current ? {...current} : {};

    next[delta.currency] = Number(((next[delta.currency] ?? 0) + Math.max(0, delta.amount)).toFixed(9));

    return next
}

/**
 * @summary Loads all daily lines from `<dir>/daily.jsonl`, skipping blank or corrupt trailing lines
 * so a killed process never loses committed days.
 * @param {String} dir
 * @returns {Map<String, Object>} Date (`YYYY-MM-DD`) to persisted day row.
 */
export function loadDailyLedger(dir) {
    const
        rows     = new Map(),
        filePath = usageLedgerPath(dir);

    if (!fs.existsSync(filePath)) return rows;

    const content = fs.readFileSync(filePath, 'utf8');

    for (const line of content.split('\n')) {
        const trimmed = line.trim();

        if (!trimmed) continue;

        try {
            const parsed = JSON.parse(trimmed);

            if (parsed && typeof parsed === 'object' && typeof parsed.date === 'string' && DATE_PATTERN.test(parsed.date)) {
                rows.set(parsed.date, {
                    agentId              : parsed.agentId ?? null,
                    context              : parsed.context ?? null,
                    cost                 : parsed.cost && typeof parsed.cost === 'object' ? {...parsed.cost} : null,
                    date                 : parsed.date,
                    recordedTurnIds      : Array.isArray(parsed.recordedTurnIds) ? [...parsed.recordedTurnIds] : [],
                    sessionCostWatermarks: parsed.sessionCostWatermarks && typeof parsed.sessionCostWatermarks === 'object'
                        ? Object.fromEntries(Object.entries(parsed.sessionCostWatermarks).map(([sid, map]) => [sid, map && typeof map === 'object' ? {...map} : {}]))
                        : null,
                    tokens               : parsed.tokens && typeof parsed.tokens === 'object' ? {...parsed.tokens} : null,
                    turns                : Number.isInteger(parsed.turns) && parsed.turns >= 0 ? parsed.turns : 0,
                    updatedAt            : typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
                    wallClockMs          : isNonNegativeFinite(parsed.wallClockMs) ? parsed.wallClockMs : 0
                })
            }
        } catch {
            // Skip malformed trailing fragment
        }
    }

    return rows
}

/**
 * @summary Atomically persists one JSON line per UTC day (chronologically sorted) with owner-only
 * `0o600` permissions.
 * @param {String}              dir
 * @param {Map<String, Object>} rows
 * @returns {String} Written ledger path.
 */
export function saveDailyLedger(dir, rows) {
    ensureUsageDir(dir);

    const
        filePath = usageLedgerPath(dir),
        sorted   = [...rows.values()].sort((a, b) => a.date.localeCompare(b.date)),
        payload  = sorted.map(row => JSON.stringify({
            agentId              : row.agentId ?? null,
            context              : row.context ?? null,
            cost                 : row.cost ?? null,
            date                 : row.date,
            recordedTurnIds      : Array.isArray(row.recordedTurnIds)
                ? row.recordedTurnIds.slice(-MAX_RECORDED_IDS_PER_DAY)
                : [],
            ...(row.sessionCostWatermarks ? {sessionCostWatermarks: row.sessionCostWatermarks} : {}),
            tokens               : row.tokens ?? null,
            turns                : row.turns ?? 0,
            updatedAt            : row.updatedAt ?? null,
            wallClockMs          : row.wallClockMs ?? 0
        })).join('\n') + (sorted.length ? '\n' : '');

    writeFileAtomicSync(filePath, payload, {encoding: 'utf8', mode: FILE_MODE});

    try {
        fs.chmodSync(filePath, FILE_MODE)
    } catch {
        // Best-effort on non-POSIX filesystems
    }

    return filePath
}

/**
 * @summary Records one completed turn into a seat's durable daily ledger, splitting cross-midnight
 * sessions by turn and ignoring duplicate `turnId` writes idempotently across restarts.
 * @param {Object} options
 * @param {String|null}                  [options.agentId=null]
 * @param {Object|null}                  [options.context=null]
 * @param {Array<{amount: Number, currency: String}>|null} [options.costDeltas=null]
 * @param {String}                        options.dir
 * @param {Number}                       [options.durationMs=0]
 * @param {String}                        options.endedAt
 * @param {Object|null}                  [options.tokens=null]
 * @param {String}                        options.turnId
 * @returns {{deduped: Boolean, row: Object}}
 */
export function recordTurnInLedger({
    agentId               = null,
    context               = null,
    costDeltas            = null,
    dir,
    durationMs            = 0,
    endedAt,
    sessionCostWatermarks = null,
    tokens                = null,
    turnId
}) {
    const
        iso  = toIsoTimestamp(endedAt),
        date = utcDayKey(iso),
        rows = loadDailyLedger(dir),
        row  = rows.get(date) ?? createEmptyDayRow(agentId, date);

    if (turnId) {
        for (const existing of rows.values()) {
            if (existing.recordedTurnIds.includes(turnId)) {
                return {deduped: true, row: existing}
            }
        }
    }

    row.agentId     = agentId ?? row.agentId;
    row.turns      += 1;
    row.wallClockMs = Math.max(0, row.wallClockMs + (isNonNegativeFinite(durationMs) ? Math.round(durationMs) : 0));
    row.tokens      = mergeDailyTokens(row.tokens, tokens);

    if (Array.isArray(costDeltas)) {
        for (const delta of costDeltas) {
            row.cost = mergeDailyCost(row.cost, delta)
        }
    }

    if (context) {
        row.context = context
    }

    if (sessionCostWatermarks && typeof sessionCostWatermarks === 'object') {
        row.sessionCostWatermarks = sessionCostWatermarks
    }

    if (turnId) {
        row.recordedTurnIds.push(turnId)
    }

    row.updatedAt = iso;
    rows.set(date, row);
    saveDailyLedger(dir, rows);

    return {deduped: false, row}
}

/**
 * @summary Shapes one persisted day row into its public read DTO with honest `'not reported'`
 * display strings and without exposing internal deduplication IDs.
 * @param {Object} row
 * @returns {Object}
 */
export function projectPublicDayRow(row) {
    const publicRow = {
        agentId    : row.agentId ?? null,
        context    : row.context ?? null,
        cost       : row.cost ? {...row.cost} : null,
        date       : row.date,
        tokens     : row.tokens ? {...row.tokens} : null,
        turns      : row.turns ?? 0,
        updatedAt  : row.updatedAt ?? null,
        wallClockMs: row.wallClockMs ?? 0
    };

    return {
        ...publicRow,
        status: formatUsageDisplay(publicRow)
    }
}

/**
 * @summary Reads one seat's daily usage lines from disk with optional inclusive UTC `from`/`to`
 * date filters and honest `'not reported'` status strings.
 * @param {Object}      options
 * @param {String|null} [options.agentId=null]
 * @param {String}       options.dir
 * @param {String|null} [options.from=null] Optional inclusive `YYYY-MM-DD` lower bound.
 * @param {String|null} [options.to=null]   Optional inclusive `YYYY-MM-DD` upper bound.
 * @returns {{agentId: String|null, days: Object[], latestContext: Object|null, status: {context: String, cost: String, tokens: String}}}
 */
export function readSeatUsage({agentId = null, dir, from = null, to = null} = {}) {
    const
        rows     = dir ? loadDailyLedger(dir) : new Map(),
        filtered = [...rows.values()]
            .filter(row => (!from || row.date >= from) && (!to || row.date <= to))
            .sort((a, b) => a.date.localeCompare(b.date)),
        days     = filtered.map(projectPublicDayRow);

    let latestContext = null,
        totalTokens   = null,
        totalCost     = null;

    for (const day of days) {
        if (day.context) latestContext = day.context;
        if (day.tokens)  totalTokens   = mergeDailyTokens(totalTokens, day.tokens);

        if (day.cost) {
            for (const [currency, amount] of Object.entries(day.cost)) {
                totalCost = mergeDailyCost(totalCost, {amount, currency})
            }
        }
    }

    return {
        agentId,
        days,
        latestContext,
        status: formatUsageDisplay({context: latestContext, cost: totalCost, tokens: totalTokens})
    }
}

/**
 * @summary Validates a host-side Fleet wire request for `readSeatUsage` and reads the seat's
 * daily usage ledger under `<agentsRoot>/<agentId>/usage`. Refuses path traversal fail-closed.
 * @param {String} agentsRoot
 * @param {Object} [params={}]
 * @returns {Object}
 */
export function readSeatUsageFromHost(agentsRoot, params = {}) {
    const agentId = typeof params?.agentId === 'string' ? params.agentId.trim() : '';

    if (!agentId || agentId.includes('..') || agentId.includes('/') || agentId.includes('\\') || !SAFE_AGENT_ID_PATTERN.test(agentId)) {
        return {
            agentId      : null,
            days         : [],
            latestContext: null,
            reason       : 'invalid-agent-id',
            status       : {context: NOT_REPORTED, cost: NOT_REPORTED, tokens: NOT_REPORTED}
        }
    }

    const
        from = typeof params.from === 'string' && DATE_PATTERN.test(params.from) ? params.from : null,
        to   = typeof params.to   === 'string' && DATE_PATTERN.test(params.to)   ? params.to   : null,
        dir  = path.resolve(agentsRoot, agentId, 'usage');

    return readSeatUsage({agentId, dir, from, to})
}
