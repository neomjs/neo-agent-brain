import crypto                       from 'node:crypto';
import fs                           from 'node:fs';
import {createRequire}              from 'node:module';
import path                         from 'node:path';
import {parseArgs as parseNodeArgs} from 'node:util';
import {
    DEFAULT_FILESYSTEM_IGNORE_DIR_SEQUENCES,
    DEFAULT_FILESYSTEM_IGNORE_EXTS,
    DEFAULT_FILESYSTEM_IGNORE_PATTERNS,
    DEFAULT_FILESYSTEM_IGNORE_SEGMENTS,
    isIgnoredRepositoryPath
} from '../../services/shared/conceptEdgeValidation.mjs';
import {isEntryModule} from '../../services/shared/isEntryModule.mjs';

const require = createRequire(import.meta.url);

/**
 * @module ai.scripts.maintenance.reconcileExcludedGraphPaths
 * @summary Reusable, idempotent dry-run audit and drift-guarded prune for excluded FILE/DIRECTORY graph nodes.
 *
 * Evaluates persisted `FILE` and `DIRECTORY` rows in SQLite `Nodes` directly against the canonical
 * `isIgnoredRepositoryPath` predicate from `conceptEdgeValidation.mjs` (zero duplicated regexes),
 * removes matching excluded nodes together with both incoming and outgoing incident edges in one
 * immediate transaction, guards `apply` against preview-to-apply selection drift, and verifies zero
 * residual excluded rows before certifying the target clean. Leaves `restore.mjs` disaster-recovery
 * import semantics and `DatabaseService.importDatabase` directory-scan policy untouched.
 */

const PATH_LABELS          = new Set(['FILE', 'DIRECTORY']);
const VALID_DRIFT_POLICIES = new Set(['reject', 'reassess']);

/**
 * @summary Creates a typed error carrying a stable reconciliation error code and structured details.
 * @param {String} code
 * @param {String} message
 * @param {Object} [details={}]
 * @returns {Error}
 */
function createReconcileError(code, message, details = {}) {
    return Object.assign(new Error(message), {code, ...details});
}

/**
 * @summary Builds the canonical ignore configuration merged with any test-supplied overrides.
 * @param {Object} [ignoreConfig={}]
 * @returns {{ignorePatterns: ReadonlyArray<String>, ignoreSegments: ReadonlyArray<String>, ignoreDirSequences: ReadonlyArray<String>, ignoreExts: ReadonlyArray<String>}}
 */
function resolveIgnoreConfig(ignoreConfig = {}) {
    return {
        ignorePatterns    : ignoreConfig.ignorePatterns     ?? DEFAULT_FILESYSTEM_IGNORE_PATTERNS,
        ignoreSegments    : ignoreConfig.ignoreSegments     ?? DEFAULT_FILESYSTEM_IGNORE_SEGMENTS,
        ignoreDirSequences: ignoreConfig.ignoreDirSequences ?? DEFAULT_FILESYSTEM_IGNORE_DIR_SEQUENCES,
        ignoreExts        : ignoreConfig.ignoreExts         ?? DEFAULT_FILESYSTEM_IGNORE_EXTS
    };
}

/**
 * @summary Categorizes an excluded repository path using the canonical ignore predicate subsets.
 * @param {String}  relativePath
 * @param {Boolean} isDirectory
 * @param {Object}  ignoreConfig
 * @returns {'wake-receiver'|'git'|'other'}
 */
function classifyExcludedCategory(relativePath, isDirectory, ignoreConfig) {
    if (isIgnoredRepositoryPath(relativePath, isDirectory, {
        ignorePatterns    : [],
        ignoreSegments    : [],
        ignoreDirSequences: ignoreConfig.ignoreDirSequences,
        ignoreExts        : []
    })) {
        return 'wake-receiver';
    }

    if (isIgnoredRepositoryPath(relativePath, isDirectory, {
        ignorePatterns    : [],
        ignoreSegments    : ['.git'],
        ignoreDirSequences: [],
        ignoreExts        : []
    })) {
        return 'git';
    }

    return 'other';
}

/**
 * @summary Extracts label and writer-exact relative repository path from a persisted `Nodes` row without stripping significant whitespace.
 * @param {{id: String, data: String}} row
 * @returns {{id: String, label: String, isDirectory: Boolean, relativePath: String|null}}
 */
export function parsePersistedPathNode(row) {
    let parsed;

    try {
        parsed = JSON.parse(row.data);
    } catch (error) {
        throw createReconcileError(
            'GRAPH_RECONCILE_MALFORMED_NODE',
            `Cannot parse persisted Nodes.data JSON for id='${row.id}': ${error.message}`,
            {nodeId: row.id}
        );
    }

    const
        label       = parsed?.label ?? parsed?.type ?? null,
        isDirectory = label === 'DIRECTORY',
        propPath    = typeof parsed?.properties?.path === 'string' && parsed.properties.path.length > 0 ? parsed.properties.path : '',
        rawPath     = propPath || (typeof row.id === 'string' && row.id.startsWith('file-') ? row.id.slice(5) : ''),
        slashed     = rawPath ? rawPath.replace(/\\/g, '/') : '',
        posixPath   = slashed ? path.posix.normalize(slashed).replace(/^\/+|\/+$/g, '').replace(/^(?:\.\/)+/, '') : '',
        normalized  = posixPath && posixPath !== '.' ? posixPath : null;

    return {
        id          : row.id,
        label,
        isDirectory,
        relativePath: normalized
    };
}

/**
 * @summary Computes a deterministic SHA-256 fingerprint over sorted excluded node and incident edge IDs.
 * @param {String[]} excludedNodeIds
 * @param {String[]} incidentEdgeIds
 * @returns {String}
 */
export function computeSelectionFingerprint(excludedNodeIds, incidentEdgeIds) {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify({
            excludedNodeIds: [...excludedNodeIds].sort(),
            incidentEdgeIds: [...incidentEdgeIds].sort()
        }))
        .digest('hex');
}

/**
 * @summary Validates an open `better-sqlite3` database handle before running graph reconciliation queries.
 * @param {Object} db
 */
function assertOpenSqliteDb(db) {
    if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
        throw createReconcileError(
            'GRAPH_RECONCILE_INVALID_DB',
            'An opened better-sqlite3 database handle is required.'
        );
    }

    if (db.open === false) {
        throw createReconcileError(
            'GRAPH_RECONCILE_DB_CLOSED',
            'SQLite database handle is closed.'
        );
    }
}

/**
 * @summary Audits persisted `FILE`/`DIRECTORY` nodes and incident edges against the canonical ignore predicate.
 * @param {Object} db Open `better-sqlite3` database containing `Nodes` and `Edges`.
 * @param {Object} [options={}]
 * @param {Object} [options.ignoreConfig] Optional override of canonical ignore lists for focused tests.
 * @returns {Object} Deterministic audit snapshot with excluded IDs, edge breakdown, positive controls, and `selectionFingerprint`.
 */
export function auditExcludedGraphPaths(db, {ignoreConfig} = {}) {
    assertOpenSqliteDb(db);

    const
        resolvedConfig = resolveIgnoreConfig(ignoreConfig),
        pathRows       = db.prepare(`
            SELECT id, data
            FROM Nodes
            WHERE COALESCE(json_extract(data, '$.label'), json_extract(data, '$.type')) IN ('FILE', 'DIRECTORY')
            ORDER BY id ASC
        `).all(),
        excludedNodes  = [],
        excludedIdSet  = new Set(),
        validPathIdSet = new Set(),
        byCategory     = {'wake-receiver': 0, git: 0, other: 0};

    let validFileNodes      = 0,
        validDirectoryNodes = 0,
        totalFileNodes      = 0,
        totalDirectoryNodes = 0;

    for (const row of pathRows) {
        const info = parsePersistedPathNode(row);

        if (!PATH_LABELS.has(info.label)) {
            continue;
        }

        if (info.isDirectory) {
            totalDirectoryNodes++;
        } else {
            totalFileNodes++;
        }

        if (info.relativePath && isIgnoredRepositoryPath(info.relativePath, info.isDirectory, resolvedConfig)) {
            const category = classifyExcludedCategory(info.relativePath, info.isDirectory, resolvedConfig);

            excludedIdSet.add(info.id);
            byCategory[category]++;
            excludedNodes.push({
                id          : info.id,
                label       : info.label,
                relativePath: info.relativePath,
                category
            });
        } else {
            validPathIdSet.add(info.id);

            if (info.isDirectory) {
                validDirectoryNodes++;
            } else {
                validFileNodes++;
            }
        }
    }

    const
        edgeRows        = db.prepare('SELECT id, source, target, type FROM Edges ORDER BY id ASC').all(),
        incidentEdgeIds = [];

    let incomingEdges           = 0,
        outgoingEdges           = 0,
        internalEdges           = 0,
        validContainsEdges      = 0,
        validIncomingReferences = 0;

    for (const edge of edgeRows) {
        const
            touchesSource = excludedIdSet.has(edge.source),
            touchesTarget = excludedIdSet.has(edge.target);

        if (touchesSource || touchesTarget) {
            incidentEdgeIds.push(edge.id);

            if (touchesTarget) incomingEdges++;
            if (touchesSource) outgoingEdges++;
            if (touchesSource && touchesTarget) internalEdges++;
        } else if (validPathIdSet.has(edge.target)) {
            if (edge.type === 'CONTAINS') {
                validContainsEdges++;
            } else {
                validIncomingReferences++;
            }
        }
    }

    const
        excludedNodeIds      = excludedNodes.map(node => node.id),
        selectionFingerprint = computeSelectionFingerprint(excludedNodeIds, incidentEdgeIds);

    return {
        clean : excludedNodeIds.length === 0 && incidentEdgeIds.length === 0,
        selectionFingerprint,
        totals: {
            pathNodes     : totalFileNodes + totalDirectoryNodes,
            fileNodes     : totalFileNodes,
            directoryNodes: totalDirectoryNodes,
            excludedNodes : excludedNodeIds.length,
            byCategory
        },
        excludedNodeIds,
        excludedNodes,
        incidentEdgeIds,
        incidentEdges       : {
            total   : incidentEdgeIds.length,
            incoming: incomingEdges,
            outgoing: outgoingEdges,
            internal: internalEdges
        },
        validControl        : {
            fileNodes         : validFileNodes,
            directoryNodes    : validDirectoryNodes,
            containsEdges     : validContainsEdges,
            incomingReferences: validIncomingReferences
        }
    };
}

/**
 * @summary Runs a dry-run audit or atomic drift-guarded prune of excluded `FILE`/`DIRECTORY` graph rows.
 *
 * Dry-run (`apply: false`) mutates zero rows and returns the live selection fingerprint. Apply
 * (`apply: true`) executes inside one `IMMEDIATE` transaction: it re-audits the live matching set
 * under the write lock, checks `expectedFingerprint` per `onDrift` (`'reject'` fails closed on any
 * preview-to-apply ID change; `'reassess'` prunes the freshly computed live set), deletes every
 * incident incoming/outgoing edge and every matching excluded node, and verifies zero residual
 * excluded nodes and incident edges before committing.
 *
 * @param {Object}  db Open `better-sqlite3` database handle.
 * @param {Object}  [options={}]
 * @param {Boolean} [options.apply=false] Execute physical deletions when `true`; audit only when `false`.
 * @param {String|null} [options.expectedFingerprint=null] Preview fingerprint from a prior dry-run audit.
 * @param {'reject'|'reassess'} [options.onDrift='reject'] Behavior when live selection differs from `expectedFingerprint`.
 * @param {Object}  [options.ignoreConfig] Optional canonical ignore-list overrides for tests.
 * @returns {Object} Structured dry-run or apply receipt.
 */
export function reconcileExcludedGraphPaths(db, {
    apply               = false,
    expectedFingerprint = null,
    onDrift             = 'reject',
    ignoreConfig
} = {}) {
    assertOpenSqliteDb(db);

    if (!VALID_DRIFT_POLICIES.has(onDrift)) {
        throw createReconcileError(
            'GRAPH_RECONCILE_INVALID_DRIFT_POLICY',
            `Unsupported onDrift policy '${onDrift}'. Expected 'reject' or 'reassess'.`
        );
    }

    if (expectedFingerprint !== null && (typeof expectedFingerprint !== 'string' || !expectedFingerprint.trim())) {
        throw createReconcileError(
            'GRAPH_RECONCILE_INVALID_FINGERPRINT',
            'expectedFingerprint must be a non-empty SHA-256 hex string when provided.'
        );
    }

    if (!apply) {
        const audit = auditExcludedGraphPaths(db, {ignoreConfig});

        return {
            mode          : 'dry-run',
            applied       : false,
            certifiedClean: audit.clean,
            audit
        };
    }

    if (db.inTransaction) {
        throw createReconcileError(
            'GRAPH_RECONCILE_ACTIVE_TRANSACTION',
            'reconcileExcludedGraphPaths(apply=true) cannot run inside an already active transaction.'
        );
    }

    const
        deleteEdgeStmt = db.prepare('DELETE FROM Edges WHERE id = ?'),
        deleteNodeStmt = db.prepare('DELETE FROM Nodes WHERE id = ?');

    const runApply = db.transaction(() => {
        const before = auditExcludedGraphPaths(db, {ignoreConfig});

        let driftReassessed = false;

        if (expectedFingerprint !== null && before.selectionFingerprint !== expectedFingerprint) {
            if (onDrift === 'reject') {
                throw createReconcileError(
                    'GRAPH_RECONCILE_SELECTION_DRIFT',
                    `Excluded graph selection changed between preview (${expectedFingerprint}) and apply (${before.selectionFingerprint}). Re-run dry-run audit or pass --reassess-on-drift.`,
                    {
                        expectedFingerprint,
                        actualFingerprint: before.selectionFingerprint,
                        before
                    }
                );
            }

            driftReassessed = true;
        }

        let removedEdges = 0,
            removedNodes = 0;

        for (const edgeId of before.incidentEdgeIds) {
            removedEdges += deleteEdgeStmt.run(edgeId).changes;
        }

        for (const nodeId of before.excludedNodeIds) {
            removedNodes += deleteNodeStmt.run(nodeId).changes;
        }

        const after = auditExcludedGraphPaths(db, {ignoreConfig});

        if (!after.clean) {
            throw createReconcileError(
                'GRAPH_RECONCILE_RESIDUAL_REMAINING',
                `Residual excluded graph rows remained after apply: nodes=${after.excludedNodeIds.length}, edges=${after.incidentEdges.total}.`,
                {after}
            );
        }

        return {
            mode          : 'apply',
            applied       : true,
            certifiedClean: true,
            driftReassessed,
            expectedFingerprint,
            before,
            removed       : {
                nodes        : removedNodes,
                edges        : removedEdges,
                incomingEdges: before.incidentEdges.incoming,
                outgoingEdges: before.incidentEdges.outgoing
            },
            after
        };
    });

    return runApply.immediate();
}

/**
 * @summary Parses CLI arguments for direct invocation of `reconcileExcludedGraphPaths.mjs`.
 * @param {String[]} argv `process.argv.slice(2)`-style argument list.
 * @returns {{dbPath: String|null, apply: Boolean, expectedFingerprint: String|null, onDrift: 'reject'|'reassess', json: Boolean}}
 */
export function parseArgs(argv) {
    const {values} = parseNodeArgs({
        args   : argv,
        strict : true,
        options: {
            db                    : {type: 'string'},
            apply                 : {type: 'boolean', default: false},
            'expected-fingerprint': {type: 'string'},
            'reassess-on-drift'   : {type: 'boolean', default: false},
            json                  : {type: 'boolean', default: false}
        }
    });

    return {
        dbPath             : values.db ? path.resolve(values.db) : null,
        apply              : Boolean(values.apply),
        expectedFingerprint: values['expected-fingerprint'] ?? null,
        onDrift            : values['reassess-on-drift'] ? 'reassess' : 'reject',
        json               : Boolean(values.json)
    };
}

/**
 * @summary Formats a bounded human-readable summary of a dry-run or apply reconciliation receipt.
 * @param {Object} receipt
 * @param {String} dbPath
 * @returns {String}
 */
export function formatReceipt(receipt, dbPath) {
    if (receipt.mode === 'dry-run') {
        const {audit} = receipt;

        return [
            `[reconcile-excluded-graph-paths] mode=dry-run db=${dbPath}`,
            `  pathNodes=${audit.totals.pathNodes} (FILE=${audit.totals.fileNodes}, DIRECTORY=${audit.totals.directoryNodes})`,
            `  excludedNodes=${audit.totals.excludedNodes} (wake-receiver=${audit.totals.byCategory['wake-receiver']}, git=${audit.totals.byCategory.git}, other=${audit.totals.byCategory.other})`,
            `  incidentEdges=${audit.incidentEdges.total} (incoming=${audit.incidentEdges.incoming}, outgoing=${audit.incidentEdges.outgoing}, internal=${audit.incidentEdges.internal})`,
            `  validControl: fileNodes=${audit.validControl.fileNodes}, directoryNodes=${audit.validControl.directoryNodes}, containsEdges=${audit.validControl.containsEdges}, incomingReferences=${audit.validControl.incomingReferences}`,
            `  selectionFingerprint=${audit.selectionFingerprint}`,
            `  certifiedClean=${audit.clean}`
        ].join('\n');
    }

    return [
        `[reconcile-excluded-graph-paths] mode=apply db=${dbPath}`,
        `  before: excludedNodes=${receipt.before.totals.excludedNodes} (wake-receiver=${receipt.before.totals.byCategory['wake-receiver']}, git=${receipt.before.totals.byCategory.git}, other=${receipt.before.totals.byCategory.other}), incidentEdges=${receipt.before.incidentEdges.total}`,
        `  removed: nodes=${receipt.removed.nodes}, edges=${receipt.removed.edges} (incoming=${receipt.removed.incomingEdges}, outgoing=${receipt.removed.outgoingEdges})`,
        `  after: excludedNodes=${receipt.after.totals.excludedNodes}, incidentEdges=${receipt.after.incidentEdges.total}, certifiedClean=${receipt.certifiedClean}`,
        `  validControlAfter: fileNodes=${receipt.after.validControl.fileNodes}, directoryNodes=${receipt.after.validControl.directoryNodes}, containsEdges=${receipt.after.validControl.containsEdges}, incomingReferences=${receipt.after.validControl.incomingReferences}`,
        `  driftReassessed=${receipt.driftReassessed}`
    ].join('\n');
}

/**
 * @summary Executes the CLI workflow against `--db <path>` or the configured Memory Core graph SQLite file.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @returns {Promise<Object>}
 */
export async function runCli(argv = process.argv.slice(2)) {
    const parsed = parseArgs(argv);
    let   dbPath = parsed.dbPath;

    if (!dbPath) {
        await import('neo.mjs/src/Neo.mjs');
        await import('neo.mjs/src/core/_export.mjs');
        const aiConfig = (await import('../../mcp/server/memory-core/config.mjs')).default;
        dbPath = path.resolve(aiConfig.storagePaths.graph);
    }

    if (!fs.existsSync(dbPath)) {
        throw createReconcileError(
            'GRAPH_RECONCILE_DB_MISSING',
            `Graph SQLite database does not exist at '${dbPath}'.`
        );
    }

    const Database = require('better-sqlite3');
    const db       = new Database(dbPath, {readonly: !parsed.apply});

    try {
        if (parsed.apply) {
            db.pragma('foreign_keys = ON');
        }

        const receipt = reconcileExcludedGraphPaths(db, {
            apply              : parsed.apply,
            expectedFingerprint: parsed.expectedFingerprint,
            onDrift            : parsed.onDrift
        });

        if (parsed.json) {
            const payload = receipt.mode === 'dry-run'
                ? {
                    mode                : receipt.mode,
                    applied             : receipt.applied,
                    certifiedClean      : receipt.certifiedClean,
                    dbPath,
                    selectionFingerprint: receipt.audit.selectionFingerprint,
                    totals              : receipt.audit.totals,
                    incidentEdges       : receipt.audit.incidentEdges,
                    validControl        : receipt.audit.validControl
                }
                : {
                    mode           : receipt.mode,
                    applied        : receipt.applied,
                    certifiedClean : receipt.certifiedClean,
                    driftReassessed: receipt.driftReassessed,
                    dbPath,
                    before         : {
                        selectionFingerprint: receipt.before.selectionFingerprint,
                        totals              : receipt.before.totals,
                        incidentEdges       : receipt.before.incidentEdges,
                        validControl        : receipt.before.validControl
                    },
                    removed: receipt.removed,
                    after  : {
                        selectionFingerprint: receipt.after.selectionFingerprint,
                        totals              : receipt.after.totals,
                        incidentEdges       : receipt.after.incidentEdges,
                        validControl        : receipt.after.validControl
                    }
                };

            console.log(JSON.stringify(payload, null, 2));
        } else {
            console.log(formatReceipt(receipt, dbPath));
        }

        return receipt;
    } finally {
        db.close();
    }
}

if (isEntryModule(import.meta.url)) {
    runCli().catch(error => {
        console.error(`[reconcile-excluded-graph-paths] ${error.code || 'ERROR'}: ${error.message}`);
        process.exitCode = 1;
    });
}
