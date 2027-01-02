#!/usr/bin/env node
import {Command, InvalidArgumentError} from 'commander';
import fs                              from 'node:fs/promises';
import path                            from 'node:path';
import {fileURLToPath}                 from 'node:url';
import {isEntryModule}                 from '../../services/shared/isEntryModule.mjs';

/**
 * @module ai/scripts/diagnostics/measureMountain3Recall
 * @summary Pure zero-Neo Mountain 3 recall corpus validator and snapshot evaluator.
 *
 * Validates the public-safe real seat-miss fixture, evaluates top-k retrievability across
 * orthogonal miss classes and calibration companions, and enforces per-question non-regression
 * plus same-corpus and passage-version comparability between baseline and candidate snapshots.
 */

const
    here                       = path.dirname(fileURLToPath(import.meta.url)),
    ISO_DATE_RE                = /^\d{4}-\d{2}-\d{2}$/,
    TICKET_OR_PULL_RE          = /^[a-z0-9._-]+\/[a-z0-9._-]+#[1-9]\d*$/i,
    DISCUSSION_REF_RE          = /^discussion:[a-z0-9._-]+(?:\/[a-z0-9._-]+)?#[1-9]\d*$/i,
    ADR_SHORT_KEY_RE           = /^[a-z0-9._-]+\/[a-z0-9._-]+#adr:[a-z0-9._-]+$/i,
    ADR_CANONICAL_KEY_RE       = /^adr:[a-z0-9.-]+(?:%3A\d+)?:[a-z0-9._~%-]+:[a-z0-9._~%-]+:(?!0000)\d{4}$/i,
    ADR_PATH_RE                = /^(?:[a-z0-9._-]+\/[a-z0-9._-]+\/)?(?:[a-z0-9._-]+\/)*learn\/(?:[a-z0-9._-]+\/)*decisions\/[a-z0-9._-]+\.md$/i,
    MEMORY_UUID_RE             = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    WINDOWS_DRIVE_PREFIX_RE    = /^[a-z]:[\\/]/i,
    ALLOWED_JUDGED_VERDICTS    = new Set(['yes', 'partly', 'no']),
    FORBIDDEN_PRIVATE_KEYS     = new Set(['prompt', 'response', 'decisionContext', 'turnText', 'rawBody', 'transcript']),
    FORBIDDEN_PRIVATE_PATTERNS = Object.freeze([
        Object.freeze({name: 'unix-host-path',     regex: /(?:^|[\s`'"(=:]|file:\/\/)\/(?:Users|home)\/[^\s`'")>\]]+/i}),
        Object.freeze({name: 'windows-host-path',  regex: /(?:^|[\s`'"(=:]|file:\/\/\/?)[A-Za-z]:\\[^\s`'")>\]]+/}),
        Object.freeze({name: 'private-repo-pro',   regex: /\bneo-pro\b/i}),
        Object.freeze({name: 'private-repo-stage', regex: /\bneo-stage\b/i}),
        Object.freeze({name: 'private-repo-biz',   regex: /\bbusiness\b/i})
    ]);

/** Default fixture path committed beside this runner. */
export const DEFAULT_FIXTURE_PATH = path.join(here, 'fixtures', 'mountain3SeatMisses.json');

/** Allowed typed record kinds across decision records and memory turns. */
export const ALLOWED_RECORD_KINDS = Object.freeze(['ticket', 'pull', 'discussion', 'adr', 'memory']);

/** Orthogonal miss classes separating invocation gaps, wrong-door lookups, and ranking misses. */
export const ALLOWED_MISS_CLASSES = Object.freeze([
    'class-1-wrong-door',
    'class-1-missed-invocation',
    'class-2-free-form',
    'class-2-explicit-ticket'
]);

/**
 * @summary Normalizes a typed record reference for deterministic exact comparison.
 * @param {String} kind Record kind from {@link ALLOWED_RECORD_KINDS}.
 * @param {String} id Raw record identifier.
 * @returns {String}
 */
export function normalizeRecordRef(kind, id) {
    const trimmed = String(id ?? '').trim();

    return kind === 'adr'
        ? trimmed.replace(/^\.\//, '').toLowerCase()
        : trimmed.toLowerCase();
}

/**
 * @summary Validates that an expected record identifier conforms strictly to its declared record kind.
 * @param {String} kind Record kind (`ticket`, `pull`, `discussion`, `adr`, or `memory`).
 * @param {String} id Candidate record identifier.
 * @returns {Boolean}
 */
export function isValidExpectedRecordId(kind, id) {
    if (typeof kind !== 'string' || typeof id !== 'string') {
        return false;
    }

    const value = id.trim();

    if (!value) {
        return false;
    }

    switch (kind) {
        case 'ticket':
        case 'pull':
            return TICKET_OR_PULL_RE.test(value);
        case 'discussion':
            return DISCUSSION_REF_RE.test(value);
        case 'adr':
            if (value.startsWith('/') || value.startsWith('\\') || WINDOWS_DRIVE_PREFIX_RE.test(value) || value.includes('..') || value.includes('\\')) {
                return false;
            }
            return ADR_SHORT_KEY_RE.test(value) || ADR_CANONICAL_KEY_RE.test(value) || ADR_PATH_RE.test(value);
        case 'memory':
            return MEMORY_UUID_RE.test(value);
        default:
            return false;
    }
}

/**
 * @summary Recursively scans a JSON value for forbidden private keys and leaked paths or repository names.
 * @param {*} value Current node to inspect.
 * @param {String} nodePath Diagnostic JSON path.
 * @param {String[]} errors Mutable error collector.
 */
function scanPublicSafety(value, nodePath, errors) {
    if (typeof value === 'string') {
        for (const pattern of FORBIDDEN_PRIVATE_PATTERNS) {
            if (pattern.regex.test(value)) {
                errors.push(`${nodePath}: contains forbidden private content (${pattern.name})`);
            }
        }
        return;
    }

    if (Array.isArray(value)) {
        value.forEach((item, index) => scanPublicSafety(item, `${nodePath}[${index}]`, errors));
        return;
    }

    if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
            const childPath = `${nodePath}.${key}`;

            if (FORBIDDEN_PRIVATE_KEYS.has(key)) {
                errors.push(`${childPath}: forbidden private field "${key}"`);
            }

            scanPublicSafety(child, childPath, errors);
        }
    }
}

/**
 * @summary Validates one seat-miss or companion record against schema and typed-identity invariants.
 * @param {Object} entry Fixture case object.
 * @param {String} label Diagnostic label for error messages.
 * @param {Boolean} expectedGating Expected `gating` flag (`true` for gating misses, `false` for companions).
 * @param {Set<String>} seenIds Shared uniqueness set across all cases.
 * @param {String[]} errors Mutable error collector.
 */
function validateCaseEntry(entry, label, expectedGating, seenIds, errors) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`${label}: must be an object`);
        return;
    }

    if (typeof entry.id !== 'string' || !entry.id.trim()) {
        errors.push(`${label}: id must be a non-empty string`);
    } else if (seenIds.has(entry.id)) {
        errors.push(`${label}: duplicate id "${entry.id}"`);
    } else {
        seenIds.add(entry.id);
    }

    if (typeof entry.question !== 'string' || !entry.question.trim()) {
        errors.push(`${label}: question must be a non-empty string`);
    }

    if (typeof entry.date !== 'string' || !ISO_DATE_RE.test(entry.date)) {
        errors.push(`${label}: date must be YYYY-MM-DD`);
    }

    if (typeof entry.sourceSeat !== 'string' || !entry.sourceSeat.trim()) {
        errors.push(`${label}: sourceSeat must be a non-empty string`);
    }

    if (!ALLOWED_MISS_CLASSES.includes(entry.missClass)) {
        errors.push(`${label}: missClass "${entry.missClass}" must be one of ${ALLOWED_MISS_CLASSES.join(', ')}`);
    }

    if (!ALLOWED_RECORD_KINDS.includes(entry.expectedKind)) {
        errors.push(`${label}: expectedKind "${entry.expectedKind}" must be one of ${ALLOWED_RECORD_KINDS.join(', ')}`);
    } else if (!isValidExpectedRecordId(entry.expectedKind, entry.expectedRecordId)) {
        errors.push(`${label}: expectedRecordId "${entry.expectedRecordId}" is invalid for kind "${entry.expectedKind}"`);
    }

    if (entry.gating !== expectedGating) {
        errors.push(`${label}: gating must be ${expectedGating}`);
    }

    if (entry.observedK !== undefined && (!Number.isInteger(entry.observedK) || entry.observedK < 1)) {
        errors.push(`${label}: observedK must be a positive integer when provided`);
    }

    if (entry.secondaryExpectedRecords !== undefined) {
        if (!Array.isArray(entry.secondaryExpectedRecords)) {
            errors.push(`${label}: secondaryExpectedRecords must be an array`);
        } else {
            entry.secondaryExpectedRecords.forEach((sec, idx) => {
                if (!sec || !ALLOWED_RECORD_KINDS.includes(sec.kind) || !isValidExpectedRecordId(sec.kind, sec.id)) {
                    errors.push(`${label}.secondaryExpectedRecords[${idx}]: invalid typed record`);
                }
            });
        }
    }
}

/**
 * @summary Validates a Mountain 3 recall fixture for schema integrity, typed IDs, and public-repo safety.
 * @param {Object} fixture Parsed fixture JSON.
 * @returns {{valid: Boolean, errors: String[], summary: Object}}
 */
export function validateFixture(fixture) {
    const errors = [];

    if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
        return {valid: false, errors: ['fixture must be a JSON object'], summary: null};
    }

    scanPublicSafety(fixture, 'fixture', errors);

    if (fixture.schemaVersion !== 1) {
        errors.push('fixture.schemaVersion must be 1');
    }

    const
        seatMisses  = Array.isArray(fixture.seatMisses) ? fixture.seatMisses : null,
        companions  = Array.isArray(fixture.companions) ? fixture.companions : null,
        judgedBlock = fixture.fourTypeJudgedQuestions,
        seenIds     = new Set();

    if (!seatMisses) {
        errors.push('fixture.seatMisses must be an array');
    } else {
        seatMisses.forEach((entry, idx) => validateCaseEntry(entry, `seatMisses[${idx}]`, true, seenIds, errors));
    }

    if (!companions) {
        errors.push('fixture.companions must be an array');
    } else {
        companions.forEach((entry, idx) => validateCaseEntry(entry, `companions[${idx}]`, false, seenIds, errors));
    }

    const
        targetGatingCount  = fixture.targetGatingCount,
        openSlotsRemaining = fixture.openSlotsRemaining ?? 0;

    if (!Number.isInteger(targetGatingCount) || targetGatingCount < 1) {
        errors.push('fixture.targetGatingCount must be a positive integer');
    } else if (!Number.isInteger(openSlotsRemaining) || openSlotsRemaining < 0) {
        errors.push('fixture.openSlotsRemaining must be a non-negative integer');
    } else if (seatMisses && seatMisses.length + openSlotsRemaining !== targetGatingCount) {
        errors.push(`fixture.seatMisses.length (${seatMisses.length}) + openSlotsRemaining (${openSlotsRemaining}) must equal targetGatingCount (${targetGatingCount})`);
    }

    const judgedVerdicts = {yes: 0, partly: 0, no: 0};
    let   youngerNumbers = [];

    if (!judgedBlock || typeof judgedBlock !== 'object' || Array.isArray(judgedBlock)) {
        errors.push('fixture.fourTypeJudgedQuestions must be an object');
    } else {
        if (judgedBlock.bar !== 12) {
            errors.push('fixture.fourTypeJudgedQuestions.bar must be 12');
        }

        if (!Array.isArray(judgedBlock.questions)) {
            errors.push('fixture.fourTypeJudgedQuestions.questions must be an array');
        } else {
            if (judgedBlock.questions.length !== 40) {
                errors.push(`fixture.fourTypeJudgedQuestions.questions must contain 40 entries (got ${judgedBlock.questions.length})`);
            }

            const seenNumbers = new Set();

            judgedBlock.questions.forEach((q, idx) => {
                const label = `fourTypeJudgedQuestions.questions[${idx}]`;

                if (!Number.isInteger(q?.n) || q.n < 1) {
                    errors.push(`${label}: n must be a positive integer`);
                } else if (seenNumbers.has(q.n)) {
                    errors.push(`${label}: duplicate question number ${q.n}`);
                } else {
                    seenNumbers.add(q.n);
                }

                if (typeof q?.asked !== 'string' || !ISO_DATE_RE.test(q.asked)) {
                    errors.push(`${label}: asked must be YYYY-MM-DD`);
                }

                if (typeof q?.question !== 'string' || !q.question.trim()) {
                    errors.push(`${label}: question must be a non-empty string`);
                }

                if (typeof q?.need !== 'string' || !q.need.trim()) {
                    errors.push(`${label}: need must be a non-empty string`);
                }

                if (!ALLOWED_JUDGED_VERDICTS.has(q?.verdict)) {
                    errors.push(`${label}: verdict must be yes, partly, or no`);
                } else {
                    judgedVerdicts[q.verdict] += 1;
                }

                if (q?.verdict === 'yes' || q?.record !== undefined) {
                    if (!isValidExpectedRecordId('ticket', q?.record)) {
                        errors.push(`${label}: record "${q?.record}" must match canonical ticket org/repo#N`);
                    }
                    if (!Number.isInteger(q?.rank) || q.rank < 1) {
                        errors.push(`${label}: rank must be a positive integer when record is set`);
                    }
                }

                if (q?.younger === true && Number.isInteger(q?.n)) {
                    youngerNumbers.push(q.n);
                }
            });

            if (judgedVerdicts.yes !== 12) {
                errors.push(`fixture.fourTypeJudgedQuestions must contain 12 "yes" verdicts (got ${judgedVerdicts.yes})`);
            }
        }
    }

    const gatingByClass = Object.fromEntries(ALLOWED_MISS_CLASSES.map(cls => [
        cls,
        seatMisses ? seatMisses.filter(entry => entry.missClass === cls).length : 0
    ]));

    return {
        valid  : errors.length === 0,
        errors,
        summary: {
            targetGatingCount     : targetGatingCount ?? null,
            gatingMissCount       : seatMisses ? seatMisses.length : 0,
            openSlotsRemaining,
            companionCount        : companions ? companions.length : 0,
            gatingByClass,
            judgedQuestionCount   : Array.isArray(judgedBlock?.questions) ? judgedBlock.questions.length : 0,
            judgedBar             : judgedBlock?.bar ?? null,
            judgedVerdicts,
            youngerQuestionNumbers: youngerNumbers
        }
    };
}

/**
 * @summary Checks whether a retrieved hit matches an expected typed record without cross-kind collision
 * or stale passage version contamination.
 * @param {Object} hit Retrieved candidate carrying `{kind, ref, stalePassageVersion?, sourceVersion?}`.
 * @param {String} expectedKind Required record kind.
 * @param {String} expectedRecordId Required canonical identifier for `expectedKind`.
 * @param {String|null} [expectedSourceVersion=null] Optional expected source revision/version.
 * @returns {{matched: Boolean, staleVersionRejected: Boolean}}
 */
export function matchesExpectedRecord(hit, expectedKind, expectedRecordId, expectedSourceVersion = null) {
    if (!hit || typeof hit !== 'object' || hit.kind !== expectedKind) {
        return {matched: false, staleVersionRejected: false};
    }

    if (!isValidExpectedRecordId(expectedKind, expectedRecordId) || typeof hit.ref !== 'string') {
        return {matched: false, staleVersionRejected: false};
    }

    if (normalizeRecordRef(expectedKind, hit.ref) !== normalizeRecordRef(expectedKind, expectedRecordId)) {
        return {matched: false, staleVersionRejected: false};
    }

    const staleByFlag    = hit.stalePassageVersion === true;
    const staleByVersion = Boolean(expectedSourceVersion && hit.sourceVersion && hit.sourceVersion !== expectedSourceVersion);

    if (staleByFlag || staleByVersion) {
        return {matched: false, staleVersionRejected: true};
    }

    return {matched: true, staleVersionRejected: false};
}

/**
 * @summary Rounds a hit ratio to four decimal places for deterministic reporting.
 * @param {Number} hits Number of matched items.
 * @param {Number} total Total items in slice.
 * @returns {Number}
 */
function computeRate(hits, total) {
    return total > 0 ? Number((hits / total).toFixed(4)) : 0;
}

/**
 * @summary Evaluates one gating miss or calibration companion against its top-k retrieved hits.
 * @param {Object} entry Fixture case.
 * @param {Object[]} rawHits Ordered hits returned for this case.
 * @param {Number} defaultK Default cutoff when the case declares no `observedK`.
 * @returns {Object}
 */
function evaluateCase(entry, rawHits, defaultK) {
    const
        effectiveK = entry.observedK ?? defaultK,
        topHits    = Array.isArray(rawHits) ? rawHits.slice(0, effectiveK) : [],
        expected   = [
            {kind: entry.expectedKind, id: entry.expectedRecordId, source: 'primary'},
            ...(Array.isArray(entry.secondaryExpectedRecords)
                ? entry.secondaryExpectedRecords.map(sec => ({kind: sec.kind, id: sec.id, source: 'secondary'}))
                : [])
        ];

    let firstRank            = null,
        matchedVia           = null,
        staleVersionRejected = false;

    for (let idx = 0; idx < topHits.length; idx += 1) {
        const hit = topHits[idx];

        for (const target of expected) {
            const check = matchesExpectedRecord(hit, target.kind, target.id, entry.expectedSourceVersion ?? null);

            if (check.staleVersionRejected) {
                staleVersionRejected = true;
            }

            if (check.matched) {
                firstRank  = idx + 1;
                matchedVia = target.source;
                break;
            }
        }

        if (firstRank !== null) {
            break;
        }
    }

    return {
        id                  : entry.id,
        missClass           : entry.missClass,
        sourceSeat          : entry.sourceSeat,
        expectedKind        : entry.expectedKind,
        expectedRecordId    : entry.expectedRecordId,
        effectiveK,
        hit                 : firstRank !== null,
        firstRank,
        matchedVia,
        staleVersionRejected: firstRank === null && staleVersionRejected,
        ...(entry.companionRole ? {companionRole: entry.companionRole} : {}),
        ...(entry.calibrationOnly ? {calibrationOnly: true} : {})
    };
}

/**
 * @summary Groups evaluated cases into per-class totals, hit counts, and ID lists.
 * @param {Object[]} evaluated Evaluated case results.
 * @returns {Object}
 */
function summarizeByClass(evaluated) {
    return Object.fromEntries(ALLOWED_MISS_CLASSES.map(cls => {
        const
            subset    = evaluated.filter(item => item.missClass === cls),
            hitIds    = subset.filter(item => item.hit).map(item => item.id),
            missedIds = subset.filter(item => !item.hit).map(item => item.id);

        return [cls, {
            total: subset.length,
            hits : hitIds.length,
            rate : computeRate(hitIds.length, subset.length),
            hitIds,
            missedIds
        }];
    }));
}

/**
 * @summary Evaluates one retrieval snapshot against gating seat misses, companions, and the judged 40-question set.
 * @param {Object} fixture Validated recall fixture.
 * @param {Object} snapshot Snapshot containing `corpusVersion`, `seatMissHits`, optional `companionHits`, `judgedHits`, and optional `judgedVerdicts`.
 * @param {Object} [options]
 * @param {Number} [options.k=5] Default top-k retrieval horizon.
 * @returns {Object}
 */
export function evaluateRecallSnapshot(fixture, snapshot, {k = 5} = {}) {
    const
        seatMissHits   = snapshot?.seatMissHits ?? {},
        companionHits  = snapshot?.companionHits ?? seatMissHits,
        judgedHits     = snapshot?.judgedHits ?? {},
        judgedVerdicts = snapshot?.judgedVerdicts ?? {},
        seatResults    = fixture.seatMisses.map(entry => evaluateCase(entry, seatMissHits[entry.id], k)),
        compResults    = fixture.companions.map(entry => evaluateCase(entry, companionHits[entry.id], k)),
        seatHitCount   = seatResults.filter(item => item.hit).length,
        compHitCount   = compResults.filter(item => item.hit).length,
        judgedBlock    = fixture.fourTypeJudgedQuestions;

    const judgedResults = judgedBlock.questions.map(q => {
        const
            key             = String(q.n),
            topHits         = Array.isArray(judgedHits[key]) ? judgedHits[key].slice(0, k) : [],
            explicitVerdict = judgedVerdicts[key];

        let firstRank            = null,
            staleVersionRejected = false;

        if (q.record) {
            for (let idx = 0; idx < topHits.length; idx += 1) {
                const check = matchesExpectedRecord(topHits[idx], q.expectedKind ?? 'ticket', q.record, q.expectedSourceVersion ?? null);

                if (check.staleVersionRejected) {
                    staleVersionRejected = true;
                }

                if (check.matched) {
                    firstRank = idx + 1;
                    break;
                }
            }
        }

        const
            hasFreshYesHit = topHits.some(hit => hit?.verdict === 'yes' && hit.stalePassageVersion !== true),
            answered       = q.verdict === 'yes'
                ? (explicitVerdict !== undefined ? explicitVerdict === 'yes' : firstRank !== null)
                : (explicitVerdict === 'yes' || hasFreshYesHit);

        return {
            n                   : q.n,
            baselineVerdict     : q.verdict,
            record              : q.record ?? null,
            younger             : q.younger === true,
            answered,
            firstRank,
            staleVersionRejected: firstRank === null && staleVersionRejected
        };
    });

    const
        answeredRows      = judgedResults.filter(row => row.answered),
        staleSeatIds      = seatResults.filter(item => item.staleVersionRejected).map(item => item.id),
        staleCompanionIds = compResults.filter(item => item.staleVersionRejected).map(item => item.id),
        staleJudgedNums   = judgedResults.filter(row => row.staleVersionRejected).map(row => row.n);

    return {
        measurementKind         : 'retrievability',
        measuresPeerActionChange: false,
        corpusVersion           : snapshot?.corpusVersion ?? null,
        k,
        seatMisses              : {
            total             : seatResults.length,
            targetGatingCount : fixture.targetGatingCount,
            openSlotsRemaining: fixture.openSlotsRemaining ?? 0,
            hits              : seatHitCount,
            rate              : computeRate(seatHitCount, seatResults.length),
            byClass           : summarizeByClass(seatResults),
            perCase           : seatResults
        },
        companions              : {
            total  : compResults.length,
            hits   : compHitCount,
            rate   : computeRate(compHitCount, compResults.length),
            byClass: summarizeByClass(compResults),
            perCase: compResults
        },
        fourTypeJudgedQuestions : {
            total           : judgedResults.length,
            bar             : judgedBlock.bar,
            hits            : answeredRows.length,
            meetsBar        : answeredRows.length >= judgedBlock.bar,
            youngerHits     : answeredRows.filter(row => row.younger).length,
            nonYoungerHits  : answeredRows.filter(row => !row.younger).length,
            answeredNumbers : answeredRows.map(row => row.n),
            missedYesNumbers: judgedResults.filter(row => row.baselineVerdict === 'yes' && !row.answered).map(row => row.n),
            perQuestion     : judgedResults
        },
        staleVersionRejections  : {
            count                : staleSeatIds.length + staleCompanionIds.length + staleJudgedNums.length,
            seatMissIds          : staleSeatIds,
            companionIds         : staleCompanionIds,
            judgedQuestionNumbers: staleJudgedNums
        }
    };
}

/**
 * @summary Compares baseline and candidate recall snapshots, enforcing same-corpus parity,
 * passage-version integrity, per-question non-regression, and the 40-question judged bar.
 * @param {Object} fixture Validated recall fixture.
 * @param {Object} baselineSnapshot Baseline retrieval snapshot.
 * @param {Object} candidateSnapshot Candidate retrieval snapshot.
 * @param {Object} [options]
 * @param {Number} [options.k=5] Default top-k retrieval horizon.
 * @returns {Object}
 */
export function compareRecallRuns(fixture, baselineSnapshot, candidateSnapshot, {k = 5} = {}) {
    const
        baseline             = evaluateRecallSnapshot(fixture, baselineSnapshot, {k}),
        candidate            = evaluateRecallSnapshot(fixture, candidateSnapshot, {k}),
        baseSeatById         = new Map(baseline.seatMisses.perCase.map(item => [item.id, item])),
        baseCompById         = new Map(baseline.companions.perCase.map(item => [item.id, item])),
        baseJudgedByNum      = new Map(baseline.fourTypeJudgedQuestions.perQuestion.map(item => [item.n, item])),
        flippedSeatMissIds   = [],
        regressedSeatMissIds = [],
        flippedByClass       = Object.fromEntries(ALLOWED_MISS_CLASSES.map(cls => [cls, {flipped: 0, regressed: 0, netFlipped: 0}]));

    for (const candCase of candidate.seatMisses.perCase) {
        const baseCase = baseSeatById.get(candCase.id);

        if (!baseCase?.hit && candCase.hit) {
            flippedSeatMissIds.push(candCase.id);
            flippedByClass[candCase.missClass].flipped    += 1;
            flippedByClass[candCase.missClass].netFlipped += 1;
        } else if (baseCase?.hit && !candCase.hit) {
            regressedSeatMissIds.push(candCase.id);
            flippedByClass[candCase.missClass].regressed  += 1;
            flippedByClass[candCase.missClass].netFlipped -= 1;
        }
    }

    const
        gainedJudgedQuestionNumbers    = [],
        regressedJudgedQuestionNumbers = [];

    for (const candQ of candidate.fourTypeJudgedQuestions.perQuestion) {
        const baseQ = baseJudgedByNum.get(candQ.n);

        if (!baseQ?.answered && candQ.answered) {
            gainedJudgedQuestionNumbers.push(candQ.n);
        } else if (baseQ?.answered && !candQ.answered) {
            regressedJudgedQuestionNumbers.push(candQ.n);
        }
    }

    const companionChanges = {
        flippedIds  : candidate.companions.perCase.filter(item => !baseCompById.get(item.id)?.hit && item.hit).map(item => item.id),
        regressedIds: candidate.companions.perCase.filter(item => baseCompById.get(item.id)?.hit && !item.hit).map(item => item.id)
    };

    const
        sameCorpusVerified = Boolean(baseline.corpusVersion && candidate.corpusVersion && baseline.corpusVersion === candidate.corpusVersion),
        hasStaleVersion    = baseline.staleVersionRejections.count > 0 || candidate.staleVersionRejections.count > 0,
        hasRegression      = regressedSeatMissIds.length > 0 || regressedJudgedQuestionNumbers.length > 0,
        meetsJudgedBar     = candidate.fourTypeJudgedQuestions.meetsBar;

    let verdict, reason;

    if (!sameCorpusVerified) {
        verdict = 'inconclusive';
        reason  = 'corpus-version-mismatch';
    } else if (hasStaleVersion) {
        verdict = 'inconclusive';
        reason  = 'stale-passage-version';
    } else if (hasRegression) {
        verdict = 'regressed';
        reason  = 'per-question-regression';
    } else if (!meetsJudgedBar) {
        verdict = 'failed-bar';
        reason  = 'below-judged-bar';
    } else if (flippedSeatMissIds.length > 0 || gainedJudgedQuestionNumbers.length > 0) {
        verdict = 'improved';
        reason  = 'net-gain-without-regression';
    } else {
        verdict = 'unchanged';
        reason  = 'no-change-meets-bar';
    }

    return {
        measurementKind         : 'retrievability',
        measuresPeerActionChange: false,
        verdict,
        reason,
        sameCorpusVerified,
        meetsJudgedBar,
        hasRegression,
        flippedSeatMissIds,
        regressedSeatMissIds,
        flippedByClass,
        gainedJudgedQuestionNumbers,
        regressedJudgedQuestionNumbers,
        companionChanges,
        baseline,
        candidate
    };
}

/**
 * @summary Parses a positive integer CLI option value.
 * @param {String} value Raw CLI flag value.
 * @returns {Number}
 */
function parsePositiveInt(value) {
    const parsed = Number.parseInt(value, 10);

    if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== String(value).trim()) {
        throw new InvalidArgumentError(`expected a positive integer, received "${value}"`);
    }

    return parsed;
}

/**
 * @summary Runs the CLI for fixture validation, single-snapshot scoring, or baseline-vs-candidate comparison.
 * @param {String[]} [argv=process.argv] Process argument vector.
 * @param {Object} [io]
 * @param {Object} [io.stdout=process.stdout] Output stream.
 * @returns {Promise<Number>} Exit code (`0` pass, `1` invalid/regression/below-bar, `2` inconclusive).
 */
export async function main(argv = process.argv, {stdout = process.stdout} = {}) {
    const program = new Command()
        .name('measureMountain3Recall')
        .description('Validates the public-safe Mountain 3 recall fixture and evaluates or compares retrieval snapshots.')
        .option('--validate-only', 'validate fixture schema and public-safety invariants without evaluating snapshots', false)
        .option('--fixture <path>', 'path to the recall fixture JSON', DEFAULT_FIXTURE_PATH)
        .option('--baseline <path>', 'path to a baseline recall snapshot JSON')
        .option('--candidate <path>', 'path to a candidate recall snapshot JSON')
        .option('--k <n>', 'default top-k cutoff for recall evaluation', parsePositiveInt, 5)
        .option('--json-out <path>', 'optional output path to write the JSON report')
        .exitOverride()
        .configureOutput({writeOut: text => stdout.write(text), writeErr: text => stdout.write(text)});

    try {
        program.parse(argv);
    } catch (error) {
        if (error?.code === 'commander.helpDisplayed') {
            return 0;
        }
        throw error;
    }

    const
        options     = program.opts(),
        fixturePath = path.resolve(options.fixture),
        fixture     = JSON.parse(await fs.readFile(fixturePath, 'utf8')),
        validation  = validateFixture(fixture);

    let report, exitCode;

    if (!validation.valid) {
        report   = {mode: 'validate', fixturePath, ...validation};
        exitCode = 1;
    } else if (options.validateOnly || (!options.baseline && !options.candidate)) {
        report   = {mode: 'validate', fixturePath, ...validation};
        exitCode = 0;
    } else if (options.baseline && options.candidate) {
        const
            baselineSnapshot  = JSON.parse(await fs.readFile(path.resolve(options.baseline), 'utf8')),
            candidateSnapshot = JSON.parse(await fs.readFile(path.resolve(options.candidate), 'utf8'));

        report   = {mode: 'compare', fixturePath, ...compareRecallRuns(fixture, baselineSnapshot, candidateSnapshot, {k: options.k})};
        exitCode = report.verdict === 'inconclusive' ? 2 : (report.verdict === 'regressed' || report.verdict === 'failed-bar' ? 1 : 0);
    } else {
        const
            snapshotPath = path.resolve(options.baseline ?? options.candidate),
            snapshot     = JSON.parse(await fs.readFile(snapshotPath, 'utf8'));

        report   = {mode: 'evaluate', fixturePath, ...evaluateRecallSnapshot(fixture, snapshot, {k: options.k})};
        exitCode = 0;
    }

    const serialized = `${JSON.stringify(report, null, 2)}\n`;

    if (options.jsonOut) {
        const outPath = path.resolve(options.jsonOut);
        await fs.mkdir(path.dirname(outPath), {recursive: true});
        await fs.writeFile(outPath, serialized, 'utf8');
    }

    stdout.write(serialized);

    return exitCode;
}

if (isEntryModule(import.meta.url)) {
    main().then(
        code  => { process.exitCode = code; },
        error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
    );
}
