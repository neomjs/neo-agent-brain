#!/usr/bin/env node
/**
 * @module ai/scripts/maintenance/markSessionInitMemories
 * @summary One-shot dry-run census, peer-auditable manifest builder, drift-guarded reversible marker,
 * and lossless rollback for historical `AGENTS_STARTUP.md` / Gemini CLI session-initialization turns
 * in Chroma `neo-agent-memory` (one-shot maintenance script scheduled for post-apply retirement).
 *
 * Dry-run by default: scans every row of `neo-agent-memory`, reports the exact `metadata.type` census
 * (failing closed if unexpected non-turn types exist), classifies pure session-init turns via
 * {@link classifySessionInitTurn}, and computes a deterministic SHA-256 `selectionFingerprint`.
 *
 * `--apply --expected-fingerprint <sha256>`: re-scans, verifies fingerprint parity (failing closed on
 * drift), and reversibly updates matched rows' Chroma metadata to `type: 'session-init'` while journaling
 * `sessionInitPriorType` and `sessionInitMarkRule` on each row (zero WAL or Chroma deletions).
 * When `--backfill-missing-type` is also passed after auditing a dry-run census with missing-type
 * non-init rows, those non-init rows receive `type: 'agent-interaction'` with `sessionInitTypeBackfilled: true`.
 *
 * `--rollback`: restores every row marked or type-backfilled by this script back to its exact prior
 * `metadata.type` (or removes `type` when `sessionInitPriorType === '__missing__'`) and clears journal keys.
 *
 * Usage:
 *   node ai/scripts/maintenance/markSessionInitMemories.mjs [--manifest <path>] [--sample <n>]
 *   node ai/scripts/maintenance/markSessionInitMemories.mjs --apply --expected-fingerprint <sha256> [--backfill-missing-type]
 *   node ai/scripts/maintenance/markSessionInitMemories.mjs --rollback
 */

import crypto from 'node:crypto';
import fs     from 'node:fs';
import path   from 'node:path';
import {
    AGENT_INTERACTION_TURN_TYPE,
    SESSION_INIT_TURN_TYPE
} from '../../services/memory-core/helpers/turnDocumentText.mjs';
import {isEntryModule}           from '../../services/shared/isEntryModule.mjs';
import {classifySessionInitTurn} from './sessionInitTurnClassifier.mjs';

const
    BATCH_SIZE            = 200,
    PAGE_SIZE             = 2000,
    MISSING_TYPE_SENTINEL = '__missing__',
    KNOWN_TURN_TYPES      = new Set([AGENT_INTERACTION_TURN_TYPE, SESSION_INIT_TURN_TYPE]),
    USAGE                 = `Usage: node ai/scripts/maintenance/markSessionInitMemories.mjs [options]

Options:
  --apply                          Reversibly mark matched rows as type='session-init'
  --expected-fingerprint <sha256>  Required with --apply; aborts if live selection drifted since dry-run
  --backfill-missing-type          With --apply, backfill non-init rows missing metadata.type to 'agent-interaction'
  --rollback                       Restore every row marked/backfilled by this script to its exact prior type
  --manifest <path>                Write full peer-reviewable candidate manifest JSON to <path>
  --sample <n>                     Number of sample entries in stdout summary (default 20)
  --help                           Show this help`;

/**
 * @summary Parses CLI flags for `markSessionInitMemories.mjs`.
 * @param {String[]} [argv=[]] Command-line arguments after script path.
 * @returns {{apply: Boolean, backfillMissingType: Boolean, expectedFingerprint: (String|null), help: Boolean, manifest: (String|null), rollback: Boolean, sample: Number}}
 */
export function parseArgs(argv = []) {
    const
        options = {
            apply              : false,
            backfillMissingType: false,
            expectedFingerprint: null,
            help               : false,
            manifest           : null,
            rollback           : false,
            sample             : 20
        },
        valueOf = index => {
            const value = argv[index];
            if (typeof value !== 'string' || value.trim() === '' || value.startsWith('--')) {
                throw new Error(`${argv[index - 1]} expects a value`);
            }
            return value.trim();
        };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];

        if (arg === '--apply') {
            options.apply = true;
        } else if (arg === '--backfill-missing-type') {
            options.backfillMissingType = true;
        } else if (arg === '--rollback') {
            options.rollback = true;
        } else if (arg === '--expected-fingerprint') {
            options.expectedFingerprint = valueOf(++index);
        } else if (arg === '--manifest') {
            options.manifest = path.resolve(valueOf(++index));
        } else if (arg === '--sample') {
            const parsed = Number(valueOf(++index));
            if (!Number.isInteger(parsed) || parsed < 0) {
                throw new Error('--sample expects a non-negative integer');
            }
            options.sample = parsed;
        } else if (arg === '--help' || arg === '-h') {
            options.help = true;
        } else {
            throw new Error(`unknown argument: ${arg}`);
        }
    }

    return options;
}

/**
 * @summary Validates mutual exclusions and required drift-guard flags before executing any write.
 * @param {Object} options Parsed options from {@link parseArgs}.
 */
export function assertOptions(options) {
    if (options.apply && options.rollback) {
        throw new Error('--apply and --rollback exclude each other');
    }
    if (options.apply && !options.expectedFingerprint) {
        throw new Error('--apply requires --expected-fingerprint <sha256> from a reviewed dry-run');
    }
    if (options.backfillMissingType && !options.apply) {
        throw new Error('--backfill-missing-type is only valid with --apply');
    }
}

/**
 * @summary Computes a deterministic SHA-256 fingerprint over sorted mark and missing-type backfill IDs.
 * @param {Object} selection
 * @param {String[]} selection.markIds Row IDs planned for `type = 'session-init'`.
 * @param {String[]} [selection.backfillMissingTypeIds=[]] Non-init missing-type row IDs planned for `'agent-interaction'`.
 * @returns {String} Hex SHA-256 digest.
 */
export function computeSelectionFingerprint({markIds, backfillMissingTypeIds = []}) {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify({
            markIds               : [...markIds].sort(),
            backfillMissingTypeIds: [...backfillMissingTypeIds].sort()
        }))
        .digest('hex');
}

/**
 * @summary Builds a bounded human-readable excerpt for peer-reviewable manifest rows.
 * @param {*} value Candidate text field.
 * @param {Number} [maxChars=140] Maximum characters to include.
 * @returns {String}
 */
function excerptOf(value, maxChars = 140) {
    const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

/**
 * @summary Formats a row timestamp as ISO-8601 when parseable, else `null`.
 * @param {*} value Epoch ms or ISO string.
 * @returns {String|null}
 */
function formatTimestamp(value) {
    if (value === undefined || value === null || value === '') return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * @summary Scans every raw-memory row in a Chroma collection in bounded pages.
 * @param {Object} collection Chroma collection supporting `get({include, limit, offset})`.
 * @returns {Promise<Array<{id: String, metadata: Object}>>}
 */
export async function scanChromaRows(collection) {
    const rows = [];

    for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await collection.get({include: ['metadatas'], limit: PAGE_SIZE, offset});
        const ids  = page?.ids || [];

        if (ids.length === 0) {
            return rows;
        }

        rows.push(...ids.map((id, index) => ({id, metadata: page.metadatas?.[index] || {}})));
    }
}

/**
 * @summary Pure planner: censuses `metadata.type` across all rows, classifies pure session-init candidates,
 * flags unexpected types (fail-closed), and produces a peer-reviewable manifest with `selectionFingerprint`.
 * @param {Array<{id: String, metadata: Object}>} rows Full scanned Chroma rows.
 * @param {Object} [options={}]
 * @param {Boolean} [options.backfillMissingType=false] Whether non-init missing-type rows enter the write plan.
 * @returns {Object} Deterministic plan object.
 */
export function planSessionInitMarking(rows, {backfillMissingType = false} = {}) {
    const typeCounts         = {};
    const byRule             = {};
    const unexpectedTypeRows = [];
    const missingTypeNonInit = [];
    const markRows           = [];
    let   alreadyMarked      = 0;
    let   archivedSkipped    = 0;
    let   substantiveKept    = 0;

    for (const row of rows) {
        const metadata = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {};
        const rawType  = typeof metadata.type === 'string' && metadata.type.trim().length > 0
            ? metadata.type.trim()
            : MISSING_TYPE_SENTINEL;

        typeCounts[rawType] = (typeCounts[rawType] || 0) + 1;

        if (rawType !== MISSING_TYPE_SENTINEL && !KNOWN_TURN_TYPES.has(rawType)) {
            unexpectedTypeRows.push({id: row.id, type: rawType});
            continue;
        }

        if (rawType === SESSION_INIT_TURN_TYPE) {
            alreadyMarked++;
            continue;
        }

        if (metadata.archivedAt) {
            archivedSkipped++;
            continue;
        }

        const verdict = classifySessionInitTurn(metadata);

        if (verdict.isSessionInit) {
            byRule[verdict.rule] = (byRule[verdict.rule] || 0) + 1;
            markRows.push({
                id             : row.id,
                metadata,
                priorType      : rawType,
                rule           : verdict.rule,
                timestamp      : formatTimestamp(metadata.timestamp),
                sessionId      : metadata.sessionId ?? null,
                agentIdentity  : metadata.agentIdentity ?? null,
                promptExcerpt  : excerptOf(metadata.prompt),
                thoughtExcerpt : excerptOf(metadata.thought ?? metadata.decisionContext),
                responseExcerpt: excerptOf(metadata.response)
            });
        } else {
            substantiveKept++;
            if (rawType === MISSING_TYPE_SENTINEL) {
                missingTypeNonInit.push({id: row.id, metadata});
            }
        }
    }

    markRows.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || '') || a.id.localeCompare(b.id));
    missingTypeNonInit.sort((a, b) => a.id.localeCompare(b.id));
    unexpectedTypeRows.sort((a, b) => a.id.localeCompare(b.id));

    const backfillPlan         = backfillMissingType ? missingTypeNonInit : [];
    const timestamps           = markRows.map(entry => entry.timestamp).filter(Boolean).sort();
    const selectionFingerprint = computeSelectionFingerprint({
        markIds               : markRows.map(entry => entry.id),
        backfillMissingTypeIds: backfillPlan.map(entry => entry.id)
    });

    return {
        selectionFingerprint,
        counts: {
            totalRows          : rows.length,
            plannedMark        : markRows.length,
            alreadyMarked,
            archivedSkipped,
            substantiveKept,
            missingTypeNonInit : missingTypeNonInit.length,
            plannedTypeBackfill: backfillPlan.length,
            unexpectedTypes    : unexpectedTypeRows.length
        },
        dateRange: {
            oldest: timestamps[0] ?? null,
            newest: timestamps.at(-1) ?? null
        },
        typeCounts,
        byRule,
        unexpectedTypeRows,
        markRows,
        backfillRows: backfillPlan
    };
}

/**
 * @summary Strips Chroma metadata keys set to `undefined` and updates rows in bounded batches.
 * @param {Object} collection Chroma collection supporting `update({ids, metadatas})`.
 * @param {Array<{id: String, metadata: Object}>} updates
 * @param {Number} [batchSize=200]
 * @returns {Promise<void>}
 */
async function updateChromaBatches(collection, updates, batchSize = BATCH_SIZE) {
    for (let index = 0; index < updates.length; index += batchSize) {
        const batch = updates.slice(index, index + batchSize);
        await collection.update({
            ids      : batch.map(entry => entry.id),
            metadatas: batch.map(entry => entry.metadata)
        });
    }
}

/**
 * @summary Applies a planned reversible session-init marking with strict unexpected-type and drift guards.
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {Object} options.plan Output of {@link planSessionInitMarking}.
 * @param {String} options.expectedFingerprint Dry-run SHA-256 `selectionFingerprint`.
 * @param {Number} [options.batchSize=200]
 * @returns {Promise<{marked: Number, typeBackfilled: Number, selectionFingerprint: String}>}
 */
export async function applySessionInitMarking({collection, plan, expectedFingerprint, batchSize = BATCH_SIZE}) {
    if (plan.unexpectedTypeRows.length > 0) {
        throw new Error(`Refusing apply: found ${plan.unexpectedTypeRows.length} row(s) with unexpected metadata.type values (${plan.unexpectedTypeRows.slice(0, 5).map(r => `${r.id}:${r.type}`).join(', ')})`);
    }

    if (plan.selectionFingerprint !== expectedFingerprint) {
        throw new Error(`Selection drift detected: expected fingerprint ${expectedFingerprint}, observed ${plan.selectionFingerprint}`);
    }

    const updates = [
        ...plan.markRows.map(entry => ({
            id      : entry.id,
            metadata: {
                ...entry.metadata,
                type                : SESSION_INIT_TURN_TYPE,
                sessionInitPriorType: entry.priorType,
                sessionInitMarkRule : entry.rule
            }
        })),
        ...plan.backfillRows.map(entry => ({
            id      : entry.id,
            metadata: {
                ...entry.metadata,
                type                     : AGENT_INTERACTION_TURN_TYPE,
                sessionInitPriorType     : MISSING_TYPE_SENTINEL,
                sessionInitTypeBackfilled: true
            }
        }))
    ];

    await updateChromaBatches(collection, updates, batchSize);

    return {
        marked              : plan.markRows.length,
        typeBackfilled      : plan.backfillRows.length,
        selectionFingerprint: plan.selectionFingerprint
    };
}

/**
 * @summary Reversibly restores every Chroma row marked or type-backfilled by this script to its exact prior state.
 * @param {Object} options
 * @param {Object} options.collection Chroma collection handle.
 * @param {Array<{id: String, metadata: Object}>} options.rows Full scanned Chroma rows.
 * @param {Number} [options.batchSize=200]
 * @returns {Promise<{restoredMarked: Number, restoredTypeBackfill: Number}>}
 */
export async function rollbackSessionInitMarking({collection, rows, batchSize = BATCH_SIZE}) {
    const updates          = [];
    let   restoredMarked   = 0;
    let   restoredBackfill = 0;

    for (const row of rows) {
        const metadata     = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {};
        const isMarked     = metadata.type === SESSION_INIT_TURN_TYPE && typeof metadata.sessionInitPriorType === 'string';
        const isBackfilled = metadata.sessionInitTypeBackfilled === true && metadata.sessionInitPriorType === MISSING_TYPE_SENTINEL;

        if (!isMarked && !isBackfilled) {
            continue;
        }

        const nextMetadata = {
            ...metadata,
            type                     : metadata.sessionInitPriorType === MISSING_TYPE_SENTINEL ? null : metadata.sessionInitPriorType,
            sessionInitPriorType     : null,
            sessionInitMarkRule      : null,
            sessionInitTypeBackfilled: null
        };

        updates.push({id: row.id, metadata: nextMetadata});
        if (isMarked) restoredMarked++;
        if (isBackfilled) restoredBackfill++;
    }

    await updateChromaBatches(collection, updates, batchSize);

    return {restoredMarked, restoredTypeBackfill: restoredBackfill};
}

/**
 * @summary Builds the peer-reviewable manifest JSON payload from a plan.
 * @param {Object} plan Output of {@link planSessionInitMarking}.
 * @returns {Object}
 */
export function buildAuditManifest(plan) {
    return {
        selectionFingerprint: plan.selectionFingerprint,
        counts              : plan.counts,
        dateRange           : plan.dateRange,
        typeCounts          : plan.typeCounts,
        byRule              : plan.byRule,
        unexpectedTypeRows  : plan.unexpectedTypeRows,
        candidates          : plan.markRows.map(({metadata, ...publicEntry}) => publicEntry)
    };
}

/**
 * @summary Creates the Chroma collection handle via `aiConfig` leaves at the CLI use site.
 * @returns {Promise<Object>}
 */
async function openMemoryCollection() {
    await import('neo.mjs/src/Neo.mjs');
    await import('neo.mjs/src/core/_export.mjs');

    const {default: aiConfig} = await import('../../mcp/server/memory-core/config.mjs');
    const {ChromaClient}      = await import('chromadb');
    const {
        createDynamicTextEmbeddingFunction,
        registerNeoChromaEmbeddingFunctions
    } = await import('../../services/shared/vector/chromaClientPrimitives.mjs');

    registerNeoChromaEmbeddingFunctions();

    const chroma = aiConfig.engines.chroma;
    const client = new ChromaClient({
        host    : chroma.host,
        port    : chroma.port,
        ssl     : false,
        database: chroma.useTestDatabase ? chroma.databaseTest : chroma.database
    });

    return client.getCollection({
        name             : aiConfig.collections.memory,
        embeddingFunction: createDynamicTextEmbeddingFunction({
            providerResolver: () => aiConfig.embeddingProvider,
            service         : 'memory-core'
        })
    });
}

/**
 * @summary CLI entrypoint supporting dry-run audit, drift-guarded `--apply`, and lossless `--rollback`.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @param {Object} [deps]
 * @param {Function} [deps.collectionFactory] Injectable collection resolver for offline tests.
 * @param {Function} [deps.stdout]
 * @param {Function} [deps.stderr]
 * @returns {Promise<Number>} Process exit code (`0` on success, `1` on validation/drift/runtime error).
 */
export async function runCli(argv = process.argv.slice(2), {
    collectionFactory = openMemoryCollection,
    stdout            = console.log,
    stderr            = console.error
} = {}) {
    try {
        const options = parseArgs(argv);

        if (options.help) {
            stdout(USAGE);
            return 0;
        }

        assertOptions(options);

        const collection = await collectionFactory();
        const rows       = await scanChromaRows(collection);

        if (options.rollback) {
            const receipt = await rollbackSessionInitMarking({collection, rows});
            stdout(JSON.stringify({mode: 'ROLLBACK', ...receipt}, null, 2));
            return 0;
        }

        const plan = planSessionInitMarking(rows, {backfillMissingType: options.backfillMissingType});

        if (options.manifest) {
            fs.mkdirSync(path.dirname(options.manifest), {recursive: true});
            fs.writeFileSync(options.manifest, JSON.stringify(buildAuditManifest(plan), null, 2));
        }

        if (!options.apply) {
            stdout(JSON.stringify({
                mode                : 'DRY-RUN',
                selectionFingerprint: plan.selectionFingerprint,
                counts              : plan.counts,
                dateRange           : plan.dateRange,
                typeCounts          : plan.typeCounts,
                byRule              : plan.byRule,
                unexpectedTypeRows  : plan.unexpectedTypeRows.slice(0, options.sample),
                sample              : plan.markRows.slice(0, options.sample).map(({metadata, ...entry}) => entry),
                ...(options.manifest ? {manifestPath: options.manifest} : {})
            }, null, 2));
            return plan.unexpectedTypeRows.length > 0 ? 1 : 0;
        }

        const receipt = await applySessionInitMarking({
            collection,
            plan,
            expectedFingerprint: options.expectedFingerprint
        });
        stdout(JSON.stringify({mode: 'APPLY', ...receipt}, null, 2));
        return 0;
    } catch (error) {
        stderr(`markSessionInitMemories failed: ${error.message}`);
        return 1;
    }
}

if (isEntryModule(import.meta.url)) {
    runCli().then(code => {
        process.exitCode = code;
    });
}
