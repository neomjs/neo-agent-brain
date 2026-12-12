import Base                                           from './Base.mjs';
import { SQLITE_IN_CLAUSE_BATCH_SIZE }                from './constants.mjs';
import { ensureIndexes }                              from './ensureIndexes.mjs';
import { isDisposableStorePath, isTestRunnerContext } from '../../services/shared/storeWriteGuard.mjs';
import {assertIdentityPublicationAbsent, assertOrdinaryGraphMutation, IDENTITY_PUBLICATION_CENSUS_INDEXES}
    from '../identityPublicationProtection.mjs';

const GRAPH_SCHEMA_VERSION                   = 1;
const GRAPH_SCHEMA_VERSION_ID                = 'graph';
const GRAPH_SCHEMA_WIPE_ENV                  = 'NEO_ALLOW_SCHEMA_WIPE';
const COMPOSITE_MESSAGE_SENT_AT_INDEX_SQL_RE = /ON\s+Nodes\s*\(\s*json_extract\(\s*data\s*,\s*'\$\.properties\.sentAt'\s*\)\s+DESC\s*,\s*id\s+DESC\s*\)\s*WHERE\s+id\s+LIKE\s+'MESSAGE:%'/i;

/**
 * @summary Indexes whose columns decide whether a read takes microseconds or walks tens of thousands of rows.
 *
 * - `idx_edges_source` finds one exact edge, and a node's edges of one type, on its own. An identity is the target of
 *   every message it ever got, so a lookup that starts at the target walks all of them.
 * - `idx_nodes_turn_presence_expiry` finds a seat's open turns among all the turns it ever had. A turn without an
 *   expiry sorts behind every date, so one range holds all open ones: `expiresAt IS NULL OR …` would walk the seat's turns.
 * - `idx_edges_direct_message`, `idx_edges_unread_receipt`, `idx_edges_legacy_broadcast` and `idx_nodes_unread_message`
 *   answer the inbox query (`buildMailboxMatchQuery()` in `MailboxService.mjs`) with the rows it wants. A seat has a
 *   handful of unread messages among tens of thousands.
 * - `idx_nodes_review_trail` holds the four fields of a message that `who_is_online` derives the review load from.
 * @type {Object[]}
 */
const GRAPH_INDEXES = [{
    name: 'idx_edges_source',
    sql : 'CREATE INDEX idx_edges_source ON Edges(source, type, target)'
}, {
    name: 'idx_edges_direct_message',
    sql : `CREATE INDEX idx_edges_direct_message ON Edges(target, source) WHERE type = 'SENT_TO'`
}, {
    name: 'idx_edges_unread_receipt',
    sql : `CREATE INDEX idx_edges_unread_receipt ON Edges(target, source) WHERE type = 'DELIVERED_TO' AND json_extract(data, '$.properties.readAt') IS NULL`
}, {
    name: 'idx_edges_legacy_broadcast',
    sql : `CREATE INDEX idx_edges_legacy_broadcast ON Edges(source) WHERE type = 'SENT_TO' AND target = 'AGENT:*' AND (json_extract(data, '$.properties.broadcastCohort') = 'legacy-unknown' OR json_extract(data, '$.properties.intendedRecipientCount') = 0)`
}, {
    name: 'idx_nodes_unread_message',
    sql : `CREATE INDEX idx_nodes_unread_message ON Nodes(id) WHERE id LIKE 'MESSAGE:%' AND json_extract(data, '$.properties.readAt') IS NULL`
}, {
    name: 'idx_nodes_review_trail',
    sql : `CREATE INDEX idx_nodes_review_trail ON Nodes(json_extract(data, '$.properties.sentAt'), json_extract(data, '$.properties.from'), json_extract(data, '$.properties.to'), json_extract(data, '$.properties.subject')) WHERE id LIKE 'MESSAGE:%'`
}, {
    name: 'idx_nodes_turn_presence_expiry',
    sql : `CREATE INDEX idx_nodes_turn_presence_expiry ON Nodes(json_extract(data, '$.properties.agentIdentity'), COALESCE(json_extract(data, '$.properties.expiresAt'), '9')) WHERE json_extract(data, '$.label') = 'AGENT_TURN_PRESENCE'`
}];

/**
 * @summary Checks whether a `sqlite_master.sql` definition declares the composite newest-first
 * `idx_nodes_message_sent_at` partial index (`(json_extract(data, '$.properties.sentAt') DESC, id DESC) WHERE id LIKE 'MESSAGE:%'`).
 * @param {String|null|undefined} sql Index DDL read from `sqlite_master`.
 * @returns {Boolean}
 */
export function isCompositeMessageSentAtIndexSql(sql) {
    return typeof sql === 'string' && COMPOSITE_MESSAGE_SENT_AT_INDEX_SQL_RE.test(sql)
}

/**
 * @summary Maps a narrow UPDATE's result to whether a row matched and was updated.
 *
 * Only `changes` can say so. `lastInsertRowid` cannot name the `GraphLog` row the `node_update` /
 * `edge_update` trigger wrote: SQLite restores `last_insert_rowid()` when a trigger program ends,
 * so after the statement it holds the connection's last PLAIN insert — `0` on a connection that has
 * not inserted yet, a stale rowid otherwise. Read as "did the write land", that reported a landed
 * receipt as a missing row on every freshly started mc-server; the own-row acknowledgement it was
 * meant to enable belongs to writer identity on the row, tracked separately.
 * @param {Object} result better-sqlite3 `RunResult`.
 * @returns {Boolean} `true` when a row was updated.
 */
function narrowWriteResult(result) {
    return result.changes > 0
}

/**
 * @summary Owns SQLite graph persistence, WAL coordination and protected ordinary-write boundaries.
 * Bounded uniquely inside backend Node.js domains, this integration leverages dynamic imports natively,
 * bypassing generic browser module restraints while translating instantaneous $O(1)$ memory mapping directly to physical data rows.
 *
 * @class Neo.ai.graph.storage.SQLite
 * @extends Neo.ai.graph.storage.Base
 */
class SQLite extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.graph.storage.SQLite'
         * @protected
         */
        className: 'Neo.ai.graph.storage.SQLite',
        /**
         * Absolute path to the sqlite file
         * @member {String|null} dbPath=null
         */
        dbPath: null
    }

    activeWriterId   = null;
    db               = null;
    writerIdColumnDb = null;

    /**
     * Evaluates backend file dependencies dynamically resolving database driver configurations.
     * Applies robust WAL PRAGMA for ultimate IO concurrency avoiding framework lock-ups natively.
     */
    async initAsync() {
        await super.initAsync();

        let me = this;

        if (!me.dbPath) {
            throw new Error('SQLite storage requires a valid dbPath config.');
        }

        // Use dynamic imports to prevent native Node module evaluation crashes inside browser/test runtimes
        const fs       = (await import('fs-extra')).default;
        const path     = (await import('path')).default;
        const Database = (await import('better-sqlite3')).default;

        await fs.ensureDir(path.dirname(me.dbPath));
        me.db = new Database(me.dbPath, { verbose: null });
        me.db.pragma('journal_mode = WAL');
        me.db.pragma('journal_size_limit = 67108864'); // 64 MiB: a reset WAL is truncated, not kept at its high-water size
        me.db.pragma('busy_timeout = 5000');
        me.db.pragma('foreign_keys = ON'); // honor schema-declared `Edges` ON DELETE CASCADE

        try {
            const rcs = await import('../../mcp/server/shared/services/RequestContextService.mjs');
            me.RequestContextService = rcs.default;
            me.normalizeUserId       = rcs.normalizeUserId;
        } catch (e) {
            // Safe fallback for browser/UI isolated executions
        }

        me.initSchema();
    }

    /**
     * @summary Initializes or migrates the persisted graph schema without silently dropping graph data.
     *
     * Evaluates current disk schemas, verifying universal JSON mapping configurations.
     * Injects strict Graph relational maps internally mitigating corrupted Edge cascade cascades cleanly.
     */
    initSchema() {
        if (!this.db) return;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');

        this.assertSupportedSchemaVersion();

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS Nodes (
                id TEXT PRIMARY KEY,
                user_id TEXT,
                data TEXT NOT NULL
            );
        `);

        // Five expression indexes over the JSON column for hot tool-boundary reads:
        // label scans (`json_extract(data, '$.label') = ?`), newest-first `MESSAGE:%` pagination
        // and horizon scans (`idx_nodes_message_sent_at`), one sender's messages in time
        // (`idx_nodes_message_sender`, the receipt read each seat's listener polls), per-agent
        // `AGENT_MEMORY` recency, and deployment-wide `SESSION` node counts
        // (`idx_nodes_session_user_id`). Legacy single-column
        // `idx_nodes_message_sent_at` definitions are rebuilt inside one immediate transaction so
        // concurrent openers serialize cleanly and tie-break `id DESC` sorts avoid a temp B-tree.
        this.db.transaction(() => {
            const existingMessageSentAtIndex = this.db.prepare(`
                SELECT sql FROM sqlite_master
                WHERE type = 'index' AND name = ?
                LIMIT 1
            `).get('idx_nodes_message_sent_at');

            if (existingMessageSentAtIndex?.sql && !isCompositeMessageSentAtIndexSql(existingMessageSentAtIndex.sql)) {
                this.db.exec('DROP INDEX IF EXISTS idx_nodes_message_sent_at');
            }

            this.db.exec(`
                CREATE INDEX IF NOT EXISTS idx_nodes_message_sent_at
                    ON Nodes(json_extract(data, '$.properties.sentAt') DESC, id DESC) WHERE id LIKE 'MESSAGE:%';
            `);
        }).immediate();

        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_nodes_label ON Nodes(json_extract(data, '$.label'));
            CREATE INDEX IF NOT EXISTS idx_nodes_message_sender
                ON Nodes(json_extract(data, '$.properties.from'), json_extract(data, '$.properties.sentAt'))
                WHERE id LIKE 'MESSAGE:%';
            CREATE INDEX IF NOT EXISTS idx_nodes_agent_memory_recency
                ON Nodes(json_extract(data, '$.properties.agentIdentity'), json_extract(data, '$.properties.timestamp'))
                WHERE json_extract(data, '$.label') = 'AGENT_MEMORY';
            CREATE INDEX IF NOT EXISTS idx_nodes_session_user_id
                ON Nodes(json_extract(data, '$.label'), COALESCE(json_extract(data, '$.properties.userId'), ''))
                WHERE json_extract(data, '$.label') = 'SESSION';
        `);

        // We store the structured relationships natively
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS Edges (
                id TEXT PRIMARY KEY,
                user_id TEXT,
                source TEXT NOT NULL,
                target TEXT NOT NULL,
                type TEXT NOT NULL,
                data TEXT NOT NULL,
                FOREIGN KEY (source) REFERENCES Nodes(id) ON DELETE CASCADE,
                FOREIGN KEY (target) REFERENCES Nodes(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_edges_target ON Edges(target);
        `);

        this.migrateLegacyGraphColumns();
        ensureIndexes(this.db, [...GRAPH_INDEXES, ...IDENTITY_PUBLICATION_CENSUS_INDEXES]);

        // The Delta Log Hardware Mechanism mimicking Global Broadcast matrices securely natively without network payloads cleanly!
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS GraphLog (
                log_id INTEGER PRIMARY KEY AUTOINCREMENT,
                entity_id TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                event_id TEXT,
                event_payload TEXT,
                writer_id TEXT
            );
        `);

        this.migrateLegacyGraphLogColumns();
        this.db.exec(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_graph_log_event_id
            ON GraphLog(event_id)
            WHERE event_id IS NOT NULL;
        `);

        // Trigger mapping logic binding Node constraints cleanly locally.
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS node_insert AFTER INSERT ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'nodes'); END;`);
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS node_update AFTER UPDATE ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'nodes'); END;`);
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS node_delete AFTER DELETE ON Nodes BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (OLD.id, 'nodes'); END;`);

        // Trigger mapping logic binding Edge constraints accurately instantly!
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS edge_insert AFTER INSERT ON Edges BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'edges'); END;`);
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS edge_update AFTER UPDATE ON Edges BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (NEW.id, 'edges'); END;`);
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS edge_delete AFTER DELETE ON Edges BEGIN INSERT INTO GraphLog(entity_id, entity_type) VALUES (OLD.id, 'edges'); END;`);

        this.registerWriterTrigger();

        // Summarization coordinator job lease + bounded replay receipt. One compressed envelope
        // is retained per session (overwritten by newer synthesis, removed by purgeSession with
        // the row), so Chroma recycle recovery never depends on an unbounded append journal.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS SummarizationJobs (
                session_id TEXT PRIMARY KEY,
                status TEXT NOT NULL CHECK(status IN ('pending', 'in_progress', 'completed', 'failed')),
                lease_token TEXT,
                expires_at INTEGER,
                retry_count INTEGER DEFAULT 0,
                result_envelope BLOB,
                result_encoding TEXT,
                result_staged_at INTEGER,
                result_acknowledged_at INTEGER,
                result_last_replayed_at INTEGER
            );
        `);

        this.migrateLegacySummarizationJobColumns();
        this.stampSchemaVersion();
    }

    /**
     * @summary Refuses unsupported persisted schemas unless the operator explicitly opts into a destructive reset.
     * @protected
     */
    assertSupportedSchemaVersion() {
        const schemaVersion = this.readGraphSchemaVersion();

        if (schemaVersion === null || schemaVersion === GRAPH_SCHEMA_VERSION) {
            return;
        }

        this.resetGraphSchemaOrThrow(
            `Unsupported SQLite graph schema version ${schemaVersion}; expected ${GRAPH_SCHEMA_VERSION}.`
        );
    }

    /**
     * @summary Reads the current graph schema version row, treating absent version metadata as legacy v1-compatible.
     * @returns {Number|null}
     * @protected
     */
    readGraphSchemaVersion() {
        if (!this.hasTable('SchemaVersion')) {
            return null;
        }

        let row;

        try {
            row = this.db.prepare('SELECT version FROM SchemaVersion WHERE id = ? LIMIT 1').get(GRAPH_SCHEMA_VERSION_ID);
        } catch (e) {
            this.resetGraphSchemaOrThrow(`Unreadable SQLite graph SchemaVersion table: ${e.message}`);
            return null;
        }

        if (!row) {
            return null;
        }

        const version = Number(row.version);

        if (!Number.isInteger(version) || version < 1) {
            this.resetGraphSchemaOrThrow(`Invalid SQLite graph schema version value: ${String(row.version)}.`);
            return null;
        }

        return version;
    }

    /**
     * @summary Adds backward-compatible columns to legacy graph tables without deleting existing rows.
     * @protected
     */
    migrateLegacyGraphColumns() {
        if (!this.hasColumn('Nodes', 'user_id')) {
            this.db.exec('ALTER TABLE Nodes ADD COLUMN user_id TEXT');
        }

        if (!this.hasColumn('Edges', 'user_id')) {
            this.db.exec('ALTER TABLE Edges ADD COLUMN user_id TEXT');
        }
    }

    /**
     * @summary Adds nullable typed-event and writer-identity columns to legacy GraphLog tables without rewriting rows.
     * Legacy NULL `writer_id` values are treated as external writers (fail closed) by {@link getDeltaLog}.
     * @protected
     */
    migrateLegacyGraphLogColumns() {
        if (!this.hasColumn('GraphLog', 'event_id')) {
            this.db.exec('ALTER TABLE GraphLog ADD COLUMN event_id TEXT');
        }

        if (!this.hasColumn('GraphLog', 'event_payload')) {
            this.db.exec('ALTER TABLE GraphLog ADD COLUMN event_payload TEXT');
        }

        if (!this.hasColumn('GraphLog', 'writer_id')) {
            this.db.exec('ALTER TABLE GraphLog ADD COLUMN writer_id TEXT');
        }

        this.writerIdColumnDb = this.db;
    }

    /**
     * @summary Registers the connection-private `TEMP` trigger that stamps `GraphLog.writer_id` for
     * cache-synchronized writes running inside {@link withWriterIdentity}.
     *
     * Persisted `main` triggers remain pure SQL and leave `writer_id` NULL, so raw SQLite handles
     * (and same-connection SQL writes that bypass RAM cache) never throw and always fail closed as
     * external writers on `syncCache()`.
     * @protected
     */
    registerWriterTrigger() {
        if (!this.db?.open) return;

        if (this.writerId === null || this.writerId === undefined) {
            this.writerId = globalThis.crypto.randomUUID();
        }

        this.db.function('neo_active_writer_id', () => this.activeWriterId);
        this.db.exec(`
            DROP TRIGGER IF EXISTS temp.neo_tag_graph_log_writer;
            CREATE TEMP TRIGGER neo_tag_graph_log_writer
            AFTER INSERT ON main.GraphLog
            WHEN NEW.writer_id IS NULL AND neo_active_writer_id() IS NOT NULL
            BEGIN
                UPDATE main.GraphLog SET writer_id = neo_active_writer_id() WHERE log_id = NEW.log_id;
            END;
        `);
    }

    /**
     * @summary Runs synchronous persistence work under this connection's `writerId` so the
     * connection-private `TEMP` trigger stamps `GraphLog.writer_id` on rows committed in lockstep
     * with in-memory cache updates. Nested calls restore the prior scope in `finally`.
     * A connection with no non-empty `writerId` stamps NULL (fail closed as external).
     * @param {Function} fn
     * @returns {*}
     */
    withWriterIdentity(fn) {
        let me   = this,
            prev = me.activeWriterId;

        me.activeWriterId = typeof me.writerId === 'string' && me.writerId.length > 0 ? me.writerId : null;

        try {
            return fn()
        } finally {
            me.activeWriterId = prev
        }
    }

    /**
     * @summary Adds the nullable, backward-compatible durable result envelope to legacy
     * `SummarizationJobs` tables without rewriting or invalidating existing lease rows.
     * @protected
     */
    migrateLegacySummarizationJobColumns() {
        const columns = {
            result_envelope        : 'BLOB',
            result_encoding        : 'TEXT',
            result_staged_at       : 'INTEGER',
            result_acknowledged_at : 'INTEGER',
            result_last_replayed_at: 'INTEGER'
        };

        for (const [name, type] of Object.entries(columns)) {
            if (!this.hasColumn('SummarizationJobs', name)) {
                this.db.exec(`ALTER TABLE SummarizationJobs ADD COLUMN ${name} ${type}`);
            }
        }
    }

    /**
     * @summary Writes the current graph schema version row after successful schema creation/migration.
     * @protected
     */
    stampSchemaVersion() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS SchemaVersion (
                id TEXT PRIMARY KEY,
                version INTEGER NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `);

        this.db.prepare(`
            INSERT INTO SchemaVersion (id, version, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(id) DO UPDATE SET
                version = excluded.version,
                updated_at = excluded.updated_at
        `).run(GRAPH_SCHEMA_VERSION_ID, GRAPH_SCHEMA_VERSION);
    }

    /**
     * @summary Resets graph schema only under the maintenance gate and without durable publication state.
     * @param {String} reason Operator-facing reset reason.
     * @protected
     */
    resetGraphSchemaOrThrow(reason) {
        if (process.env[GRAPH_SCHEMA_WIPE_ENV] !== 'true') {
            throw new Error(
                `${reason} Refusing destructive graph schema reset for ${this.dbPath || ':memory:'}. ` +
                `Set ${GRAPH_SCHEMA_WIPE_ENV}=true only for deliberate maintenance.`
            );
        }

        this.db.transaction(() => {
            assertIdentityPublicationAbsent(this.db);

            console.warn(
                `[SQLite] ${GRAPH_SCHEMA_WIPE_ENV}=true; resetting graph schema at ` +
                `${this.dbPath || ':memory:'}. Reason: ${reason}`
            );

            this.db.exec(`
                DROP TRIGGER IF EXISTS node_insert;
                DROP TRIGGER IF EXISTS node_update;
                DROP TRIGGER IF EXISTS node_delete;
                DROP TRIGGER IF EXISTS edge_insert;
                DROP TRIGGER IF EXISTS edge_update;
                DROP TRIGGER IF EXISTS edge_delete;
                DROP TABLE IF EXISTS SummarizationJobs;
                DROP TABLE IF EXISTS GraphLog;
                DROP TABLE IF EXISTS Edges;
                DROP TABLE IF EXISTS Nodes;
                DROP TABLE IF EXISTS SchemaVersion;
            `);
        }).immediate();
    }

    /**
     * @summary Checks whether a persisted SQLite table exists.
     * @param {String} tableName
     * @returns {Boolean}
     * @protected
     */
    hasTable(tableName) {
        return Boolean(this.db.prepare(`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name = ?
            LIMIT 1
        `).get(tableName));
    }

    /**
     * @summary Checks whether a persisted SQLite table contains a column.
     * @param {String} tableName
     * @param {String} columnName
     * @returns {Boolean}
     * @protected
     */
    hasColumn(tableName, columnName) {
        if (!this.hasTable(tableName)) {
            return false;
        }

        return this.db.prepare(`PRAGMA table_info(${tableName})`).all().some(column => column.name === columnName);
    }

    /**
     * @summary Classifies a SQLite path as disposable (test-isolated) versus a live production database.
     *
     * Delegates to the Agent-OS-wide `storeWriteGuard.isDisposableStorePath` classifier — one definition of
     * "safe to mutate from a test" (`:memory:`, an OS-temp / repo-`tmp/`, or any `*test*` path) shared across
     * the graph store and the file-stores so no per-store classifier drifts. Used here by both `clear()`'s
     * production-wipe guard and `assertTestWriteIsolated()`.
     * @param {String|null} [dbPath=this.dbPath]
     * @returns {Boolean}
     * @protected
     */
    isDisposableDbPath(dbPath=this.dbPath) {
        return isDisposableStorePath(dbPath);
    }

    /**
     * @summary Fail-closed guard: a test context MUST NOT write to a production graph database.
     *
     * The write-path twin of `clear()`'s production-wipe guard. Graph writes were otherwise unguarded, so a bare
     * `npx playwright test` — which, unlike `playwright.config.unit.mjs`, never sets `UNIT_TEST_MODE`, so
     * `storagePaths.graph` resolves to the live `graphProd` — would silently write test rows into the shared
     * production graph (the live-DB orphan-bleed / backlog-corruption vector).
     *
     * Inserts are constant in production, so a target-path refusal (the shape that is correct for *destructive*
     * ops in `DestructiveOperationGuard`) would break the live runtime. This therefore keys on the test
     * **caller**, not the target: it fires only when a test runner is detected (`TEST_WORKER_INDEX`, which
     * Playwright sets in every worker process, or `UNIT_TEST_MODE`) AND the resolved path is production-like.
     * It is config-independent — it fires regardless of harness or config state (the prior live-collection-wipe
     * lesson). Zero production blast: the live runtime sets neither signal, so this early-returns.
     *
     * @param {Object} [options]
     * @param {String} [options.dbPath=this.dbPath] Resolved SQLite path; injectable for tests.
     * @param {Object} [options.env=process.env]    Environment map; injectable for tests.
     * @throws {Error} When a test context targets a production graph path.
     * @protected
     */
    assertTestWriteIsolated({dbPath=this.dbPath, env=process.env}={}) {
        if (!isTestRunnerContext(env) || this.isDisposableDbPath(dbPath)) return;

        throw new Error(
            `GRAPH_WRITE_GUARD: refusing a graph write to the production database "${dbPath}" from a test ` +
            `context (TEST_WORKER_INDEX/UNIT_TEST_MODE detected). Tests MUST run with UNIT_TEST_MODE=true, so ` +
            `storagePaths.graph resolves to the in-memory graphTest — a bare \`npx playwright test\` would ` +
            `otherwise pollute the live graph.`
        );
    }

    /**
     * @summary Persists ordinary node upserts after protected-state checks in one physical transaction.
     * @param {Object[]} nodes
     */
    addNodes(nodes) {
        if (!this.db || !nodes || nodes.length === 0) return;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        this.assertTestWriteIsolated();
        const stmt = this.db.prepare(`
            INSERT INTO Nodes (id, user_id, data)
            VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data, user_id=excluded.user_id
        `);

        const insertMany = this.db.transaction((nodesList) => {
            for (const node of nodesList) {
                const isRecord = node.isRecord;
                const nodeData = {
                    id        : isRecord ? node.get('id') : node.id,
                    label     : isRecord ? node.get('label') : node.label,
                    properties: isRecord ? node.get('properties') : node.properties
                };

                if (typeof nodeData.id !== 'string' || nodeData.id.length === 0) {
                    throw new Error(`SQLite graph node writes require a non-empty string id. Received: ${String(nodeData.id)}`);
                }

                assertOrdinaryGraphMutation(this.db, {table: 'Nodes', id: nodeData.id, record: nodeData});
                stmt.run(nodeData.id, nodeData.properties?.userId || null, JSON.stringify(nodeData));
            }
        });

        insertMany.immediate(nodes);
    }

    /**
     * @summary Shared preflight for the narrow property writers. Returns the JSON path, or `null`
     * when there is no database to write to.
     *
     * `table` and `property` are interpolated into the statement — neither a table name nor a JSON
     * path can be a bound parameter — so both are validated against strict shapes here rather than at
     * each call site, where one of the two would eventually be forgotten.
     * @param {String} caller Method name, for the error message.
     * @param {String} table
     * @param {String} property
     * @returns {String|null}
     * @private
     */
    assertNarrowWrite(caller, table, property) {
        if (!this.db) return null;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        this.assertTestWriteIsolated();

        if (table !== 'Nodes' && table !== 'Edges') {
            throw new Error(`${caller} supports 'Nodes' and 'Edges'. Received: ${String(table)}`);
        }

        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(property)) {
            throw new Error(`${caller} property must be a plain identifier. Received: ${String(property)}`);
        }

        return `$.properties.${property}`
    }

    /**
     * @summary Sets ONE property under `$.properties`, in SQL, only when it is currently absent.
     *
     * `json_set` rewrites a single path instead of replacing the document, so a field another process
     * committed between our read and our write survives. The `IS NULL` predicate makes write-once an
     * atomic property of the statement rather than a caller-side read-then-check, which would race the
     * very window it is meant to close.
     *
     * `table` and `property` are interpolated (neither a table name nor a JSON path can be a bound
     * parameter), so both are validated against strict shapes first. `value` is bound.
     *
     * @param {String} table `'Nodes'` or `'Edges'`.
     * @param {String} id Record id.
     * @param {String} property Property name under `$.properties`; identifier characters only.
     * @param {*} value Value to set.
     * @returns {Boolean} `true` only when this statement wrote.
     */
    setRecordPropertyIfAbsent(table, id, property, value) {
        const path = this.assertNarrowWrite('setRecordPropertyIfAbsent', table, property);

        if (!path) return false;

        return this.db.transaction(() => {
            assertOrdinaryGraphMutation(this.db, {table, id});
            return narrowWriteResult(this.db.prepare(`
                UPDATE ${table}
                SET   data = json_set(data, '${path}', ?)
                WHERE id = ?
                  AND json_extract(data, '${path}') IS NULL
            `).run(value, id));
        }).immediate();
    }

    /**
     * @summary Sets one property under `$.properties` in SQL, whatever its current value.
     *
     * Same single-path `json_set` as the write-once variant, without the `IS NULL` predicate: a read
     * receipt or an archive flag legitimately changes more than once, so guarding on absence would
     * silently drop the second write. Narrowness is the shared property; write-once is not.
     * @param {String} table `'Nodes'` or `'Edges'`.
     * @param {String} id Record id.
     * @param {String} property Property name under `$.properties`; identifier characters only.
     * @param {*} value Value to set; `null` sets JSON null rather than removing the key.
     * @returns {Boolean} `true` when a row matched and was updated.
     */
    setRecordProperty(table, id, property, value) {
        const path = this.assertNarrowWrite('setRecordProperty', table, property);

        if (!path) return false;

        return this.db.transaction(() => {
            assertOrdinaryGraphMutation(this.db, {table, id});
            return narrowWriteResult(this.db.prepare(`
                UPDATE ${table}
                SET   data = json_set(data, '${path}', ?)
                WHERE id = ?
            `).run(value, id));
        }).immediate();
    }

    /**
     * @summary Sets one property under `$.properties` across a batch of record ids in one immediate transaction.
     *
     * Uses the same narrow single-path `json_set` and write-guard checks as {@link setRecordProperty}, preparing
     * the statement once per batch so large bulk drains stay O(1) in heap and avoid one transaction per row.
     * @param {String}   table    `'Nodes'` or `'Edges'`.
     * @param {String[]} ids      Record ids to update.
     * @param {String}   property Property name under `$.properties`; identifier characters only.
     * @param {*}        value    Value to set; `null` sets JSON null rather than removing the key.
     * @returns {String[]} Subset of `ids` whose rows matched and were updated.
     */
    setRecordPropertyBatch(table, ids, property, value) {
        const path = this.assertNarrowWrite('setRecordPropertyBatch', table, property);

        if (!path || !Array.isArray(ids) || ids.length === 0) return [];

        return this.db.transaction(() => {
            const
                stmt    = this.db.prepare(`UPDATE ${table} SET data = json_set(data, '${path}', ?) WHERE id = ?`),
                updated = [];

            for (const id of ids) {
                assertOrdinaryGraphMutation(this.db, {table, id});
                if (narrowWriteResult(stmt.run(value, id))) updated.push(id);
            }

            return updated
        }).immediate();
    }

    /**
     * @summary Persists ordinary edge upserts after checking protected records and endpoints under serialization.
     * @param {Object[]} edges
     */
    addEdges(edges) {
        if (!this.db || !edges || edges.length === 0) return;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        this.assertTestWriteIsolated();
        const stmt = this.db.prepare(`
            INSERT INTO Edges (id, user_id, source, target, type, data)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                user_id=excluded.user_id,
                source=excluded.source,
                target=excluded.target,
                type=excluded.type,
                data=excluded.data
        `);

        const insertMany = this.db.transaction((edgesList) => {
            for (const edge of edgesList) {
                const isRecord = edge.isRecord;
                const edgeData = {
                    id        : isRecord ? edge.get('id') : edge.id,
                    source    : isRecord ? edge.get('source') : edge.source,
                    target    : isRecord ? edge.get('target') : edge.target,
                    type      : isRecord ? edge.get('type') : edge.type,
                    properties: isRecord ? edge.get('properties') : edge.properties
                };
                assertOrdinaryGraphMutation(this.db, {table: 'Edges', id: edgeData.id, record: edgeData});
                stmt.run(edgeData.id, edgeData.properties?.userId || null, edgeData.source, edgeData.target, edgeData.type || null, JSON.stringify(edgeData));
            }
        });

        insertMany.immediate(edges);
    }

    /**
     * @summary Removes ordinary nodes without cascading protected relations away.
     * @param {Object[]|String[]} nodes
     * @returns {Number} Exact number of SQLite `Nodes` rows deleted.
     */
    removeNodes(nodes) {
        if (!this.db || !nodes || nodes.length === 0) return 0;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        this.assertTestWriteIsolated();
        const stmt = this.db.prepare('DELETE FROM Nodes WHERE id = ?');

        const removeMany = this.db.transaction((nodesList) => {
            let removedNodes = 0;
            for (const node of nodesList) {
                let resolvedId = typeof node === 'object' ? node.id : node;
                assertOrdinaryGraphMutation(this.db, {table: 'Nodes', id: resolvedId, remove: true});
                removedNodes += stmt.run(resolvedId).changes;
            }
            return removedNodes;
        });

        return removeMany.immediate(nodes);
    }

    /**
     * @summary Atomically removes one unprotected physical node only while it remains unreferenced.
     * The optional JSON-path guard keeps destructive cleanup bound to the exact
     * source marker that authorized it. A single conditional DELETE closes the
     * check/delete race across SQLite connections: a competing edge either commits
     * first and blocks this deletion, or loses the node FK after this deletion wins.
     *
     * This is a physical graph invariant, so it deliberately ignores requester RLS.
     * @param {String} nodeId
     * @param {Object} [options]
     * @param {String|null} [options.requiredPropertyPath=null] Rooted dotted object path with identifier-only segments.
     * @param {String|Number|Boolean|null} [options.requiredPropertyValue]
     * @returns {Boolean} `true` only when the row was removed.
     */
    removeNodeIfUnreferenced(nodeId, {
        requiredPropertyPath=null,
        requiredPropertyValue
    }={}) {
        if (!this.db?.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        if (typeof nodeId !== 'string' || nodeId.length === 0) {
            throw new TypeError('removeNodeIfUnreferenced requires a non-empty node id.');
        }
        if (requiredPropertyPath != null
            && (typeof requiredPropertyPath !== 'string'
                || !/^\$\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(requiredPropertyPath))) {
            throw new TypeError('requiredPropertyPath must use rooted dotted identifier syntax, e.g. `$.properties.marker`.');
        }

        this.assertTestWriteIsolated();

        const
            propertyGuard = requiredPropertyPath == null
                ? ''
                : 'AND json_extract(Nodes.data, ?) IS ?',
            statement     = this.db.prepare(`
                DELETE FROM Nodes
                WHERE Nodes.id = ?
                  ${propertyGuard}
                  AND NOT EXISTS (
                      SELECT 1 FROM Edges
                      WHERE Edges.source = Nodes.id OR Edges.target = Nodes.id
                  )
            `),
            propertyValue = typeof requiredPropertyValue === 'boolean'
                ? Number(requiredPropertyValue)
                : requiredPropertyValue,
            result        = this.db.transaction(() => {
                assertOrdinaryGraphMutation(this.db, {table: 'Nodes', id: nodeId, remove: true});
                return requiredPropertyPath == null
                    ? statement.run(nodeId)
                    : statement.run(nodeId, requiredPropertyPath, propertyValue);
            }).immediate();

        return result.changes === 1
    }

    /**
     * @summary Removes ordinary edges after protected-state checks in one physical transaction.
     * @param {Object[]|String[]} edges
     */
    removeEdges(edges) {
        if (!this.db || !edges || edges.length === 0) return;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        this.assertTestWriteIsolated();
        const stmt = this.db.prepare('DELETE FROM Edges WHERE id = ?');

        const removeMany = this.db.transaction((edgesList) => {
            for (const edge of edgesList) {
                let resolvedId = typeof edge === 'object' ? edge.id : edge;
                assertOrdinaryGraphMutation(this.db, {table: 'Edges', id: resolvedId, remove: true});
                stmt.run(resolvedId);
            }
        });

        removeMany.immediate(edges);
    }

    /**
     * @summary Commits an ordinary mutation batch after protected-state checks in one physical transaction.
     * @param {Object[]} diffLog Array of mutation traces generated by internal transaction maps.
     * @returns {{removedNodes: Number}} Physical mutation counts committed to SQLite.
     */
    executeTransaction(diffLog) {
        if (!this.db || !diffLog || diffLog.length === 0) return {removedNodes: 0};
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        this.assertTestWriteIsolated();

        const insertNodeStmt = this.db.prepare(`
            INSERT INTO Nodes (id, user_id, data) VALUES (?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data, user_id=excluded.user_id
        `);
        const removeNodeStmt = this.db.prepare('DELETE FROM Nodes WHERE id = ?');

        const insertEdgeStmt = this.db.prepare(`
            INSERT INTO Edges (id, user_id, source, target, type, data) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id, source=excluded.source, target=excluded.target, type=excluded.type, data=excluded.data
        `);
        const removeEdgeStmt = this.db.prepare('DELETE FROM Edges WHERE id = ?');

        const batchCommit = this.db.transaction((logs) => {
            let removedNodes = 0;
            for (const {type, mutation} of logs) {
                const table = type === 'nodes' ? 'Nodes' : type === 'edges' ? 'Edges' : null;
                if (!table) continue;
                for (const record of mutation.addedItems || []) {
                    assertOrdinaryGraphMutation(this.db, {table, id: record.id, record});
                }
                for (const record of mutation.removedItems || []) {
                    assertOrdinaryGraphMutation(this.db, {table, id: record.id, remove: true});
                }
            }
            for (const trace of logs) {
                const storeType = trace.type;
                const mutation  = trace.mutation;

                if (storeType === 'nodes') {
                    if (mutation.addedItems) {
                        for (const node of mutation.addedItems) insertNodeStmt.run(node.id, node.properties?.userId || null, JSON.stringify(node));
                    }
                    if (mutation.removedItems) {
                        for (const node of mutation.removedItems) removedNodes += removeNodeStmt.run(node.id).changes;
                    }
                } else if (storeType === 'edges') {
                    if (mutation.addedItems) {
                        for (const edge of mutation.addedItems) insertEdgeStmt.run(edge.id, edge.properties?.userId || null, edge.source, edge.target, edge.type || null, JSON.stringify(edge));
                    }
                    if (mutation.removedItems) {
                        for (const edge of mutation.removedItems) removeEdgeStmt.run(edge.id);
                    }
                }
            }
            return {removedNodes};
        });

        return batchCommit.immediate(diffLog);
    }

    /**
     * @summary Clears ordinary disposable graph rows only when publication history and its fence are absent.
     * This raw owner has no served plane identity; publication-bearing graphs require qualified truncation.
     */
    clear() {
        if (!this.db) return;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');

        // Prevent accidental test-driven wipes of non-temporary graph databases (shares isDisposableDbPath
        // with assertTestWriteIsolated so the destructive- and write-guards classify prod paths identically).
        if (!this.isDisposableDbPath()) {
            throw new Error(`FATAL: Attempted to clear a non-temporary SQLite database natively! Path: ${this.dbPath}`);
        }
        if (this.db.inTransaction) {
            throw new Error('Native graph clear requires its own physical transaction.');
        }

        this.db.transaction(() => {
            assertIdentityPublicationAbsent(this.db);
            this.db.exec('DELETE FROM Edges');
            this.db.exec('DELETE FROM Nodes');
        }).immediate();
    }

    /**
     * Retrieves the absolute maximum GraphLog ID currently tracked avoiding lock dependencies organically.
     * @returns {Number}
     */
    getLatestLogId() {
        if (!this.db) return 0;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        try {
            let maxLogQuery = this.db.prepare('SELECT MAX(log_id) as max_id FROM GraphLog').get();
            return maxLogQuery.max_id || 0;
        } catch (e) { return 0; }
    }

    /**
     * @summary The oldest GraphLog ID the retained tail still holds, or 0 for an empty log.
     * @returns {Number}
     */
    getOldestLogId() {
        return this.db.prepare('SELECT MIN(log_id) FROM GraphLog').pluck().get() ?? 0
    }

    /**
     * @summary Appends one immutable typed event to GraphLog.
     *
     * This method deliberately does not open its own transaction. Callers that couple an event to
     * a source mutation must invoke it inside the same `better-sqlite3` transaction as that write;
     * standalone operational events may call it directly.
     * @param {Object} args
     * @param {String} args.entityId Source entity id.
     * @param {String} args.eventId Durable server-owned event id.
     * @param {String} args.eventType Typed GraphLog event vocabulary.
     * @param {Object} args.payload Immutable event snapshot.
     * @returns {{eventId:String,logId:Number}}
     */
    appendGraphLogEvent({entityId, eventId, eventType, payload} = {}) {
        if (!this.db?.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        if (typeof entityId !== 'string' || !entityId) throw new TypeError('GraphLog event entityId must be a non-empty string.');
        if (typeof eventId !== 'string' || !eventId) throw new TypeError('GraphLog event eventId must be a non-empty string.');
        if (typeof eventType !== 'string' || !eventType) throw new TypeError('GraphLog event eventType must be a non-empty string.');
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('GraphLog event payload must be an object.');

        const info = this.db.prepare(`
            INSERT INTO GraphLog(entity_id, entity_type, event_id, event_payload)
            VALUES (?, ?, ?, ?)
        `).run(entityId, eventType, eventId, JSON.stringify(payload));

        return {eventId, logId: Number(info.lastInsertRowid)}
    }

    /**
     * Executes localized sequence polling isolating un-processed Native SQL edits securely resolving Cache Coherence natively cleanly.
     * Maps `AFTER UPDATE/INSERT/DELETE` trigger records stored in `GraphLog` locally comparing explicitly sequentially securely validating remote worker diffs internally perfectly accurately.
     * @see Neo.ai.graph.Database#syncCache
     * The optional raw-row limit is applied by SQLite before result materialization. Consumers
     * that need to remain schedulable under a large mutation wave can therefore page the journal
     * without first allocating or walking the full tail. Existing callers retain the historical
     * unbounded behavior by omitting `options.limit`.
     *
     * @param {Number} sinceId
     * @param {Object} [options]
     * @param {Number|null} [options.limit=null] Positive maximum raw GraphLog rows to materialize.
     * @param {Number|null} [options.untilId=null] Inclusive upper log-id boundary for a frozen page sequence.
     * @param {String|null} [options.excludeWriterId=null] Opt-in writer identity whose node/edge invalidations are skipped; raw rows still advance `lastLogId` and `hasMore`, typed `events` are never filtered, and NULL `writer_id` rows (legacy or raw connections) are never excluded.
     * @returns {Object} { lastLogId, invalidNodes, invalidEdges, events, entityLogIds, hasMore }
     */
    getDeltaLog(sinceId = 0, {limit = null, untilId = null, excludeWriterId = null} = {}) {
        const isBounded      = limit !== null && limit !== undefined;
        const hasUpperBound  = untilId !== null && untilId !== undefined;
        const excludedWriter = excludeWriterId === undefined ? null : excludeWriterId;

        if (isBounded && (!Number.isInteger(limit) || limit <= 0)) {
            throw new TypeError('GraphLog delta limit must be a positive integer.');
        }
        if (hasUpperBound && (!Number.isInteger(untilId) || untilId < 0)) {
            throw new TypeError('GraphLog delta upper bound must be a non-negative integer.');
        }
        if (excludedWriter !== null && (typeof excludedWriter !== 'string' || excludedWriter.length === 0)) {
            throw new TypeError('GraphLog delta excludeWriterId must be null or a non-empty string.');
        }

        if (!this.db) return {
            lastLogId: sinceId, invalidNodes: [], invalidEdges: [], events: [], entityLogIds: new Map(), hasMore: false
        };
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');

        const filterWriter = excludedWriter !== null
            && (this.writerIdColumnDb === this.db || (this.hasColumn('GraphLog', 'writer_id') && Boolean(this.writerIdColumnDb = this.db)));

        let query = filterWriter
            ? `
            SELECT log_id, entity_id, entity_type, event_id, event_payload, writer_id
            FROM GraphLog
            WHERE log_id > ?
        `
            : `
            SELECT log_id, entity_id, entity_type, event_id, event_payload
            FROM GraphLog
            WHERE log_id > ?
        `;
        const queryArgs = [sinceId];

        if (hasUpperBound) {
            query += ' AND log_id <= ?';
            queryArgs.push(untilId);
        }

        query += ' ORDER BY log_id ASC';
        if (isBounded) {
            query += ' LIMIT ?';
            queryArgs.push(limit + 1);
        }

        let logs = this.db.prepare(query).all(...queryArgs);

        const hasMore = isBounded && logs.length > limit;
        if (hasMore) logs = logs.slice(0, limit);

        let maxId           = sinceId;
        let invalidNodes    = new Set();
        let invalidEdgesMap = new Map();
        let events          = [];
        let entityLogIds    = new Map();

        for (let trace of logs) {
            maxId = trace.log_id > maxId ? trace.log_id : maxId;
            if (trace.entity_type === 'nodes') {
                if (filterWriter && trace.writer_id === excludedWriter) continue;
                invalidNodes.add(trace.entity_id);
                entityLogIds.set(trace.entity_id, trace.log_id);
            }
            else if (trace.entity_type === 'edges') {
                if (filterWriter && trace.writer_id === excludedWriter) continue;
                invalidEdgesMap.set(trace.entity_id, {id: trace.entity_id, logId: trace.log_id});
                entityLogIds.set(trace.entity_id, trace.log_id);
            }
            else if (trace.event_id && trace.event_payload) {
                events.push({
                    log_id       : trace.log_id,
                    entity_id    : trace.entity_id,
                    entity_type  : trace.entity_type,
                    event_id     : trace.event_id,
                    event_payload: trace.event_payload
                });
            }
        }

        if (invalidEdgesMap.size > 0) {
            let edgeIds   = Array.from(invalidEdgesMap.keys());
            let chunkSize = SQLITE_IN_CLAUSE_BATCH_SIZE;
            for (let i = 0; i < edgeIds.length; i += chunkSize) {
                let chunk        = edgeIds.slice(i, i + chunkSize);
                let placeholders = chunk.map(() => '?').join(',');
                let edgesQuery   = this.db.prepare(`SELECT id, source, target FROM Edges WHERE id IN (${placeholders})`);
                let edgesData    = edgesQuery.all(...chunk);
                for (let row of edgesData) {
                    invalidEdgesMap.set(row.id, {...invalidEdgesMap.get(row.id), source: row.source, target: row.target});
                }
            }
        }

        return {
            lastLogId   : maxId,
            invalidNodes: Array.from(invalidNodes),
            invalidEdges: Array.from(invalidEdgesMap.values()),
            events,
            entityLogIds,
            hasMore
        };
    }

    /**
     * @summary Limits a read to the rows the bound requester may see: its own, ownerless ones and those shared with
     * the team.
     *
     * The key is resolved canonically (normalized, no `@`) and matches BOTH stored forms, because the `user_id` column
     * was written in either. A cold load runs before `GraphService.isRlsVisible`, so it has to recover an owner's own
     * rows without widening across tenants. Mirrors `searchNodes`.
     * @returns {{params: String[], sql: String}} `sql` continues a `WHERE` clause, `params` follow its own.
     * @protected
     */
    getRowFilter() {
        const rcs       = this.RequestContextService,
              rawUserId = rcs ? (rcs.getUserId?.() ?? rcs.getAgentIdentityNodeId?.()) : null,
              userId    = rawUserId == null ? null : (this.normalizeUserId ? this.normalizeUserId(rawUserId) : rawUserId);

        return {
            params: [userId, userId == null ? null : '@' + userId],
            sql   : `AND (user_id = ? OR user_id = ? OR user_id IS NULL OR json_extract(data, '$.properties.sharedEntity') = 1 OR json_extract(data, '$.properties.visibility') = 'team')`
        }
    }

    /**
     * @summary Reads one node the bound requester may see, and none of its edges.
     * @see Neo.ai.graph.Database#getNode
     * @param {String} nodeId
     * @returns {Object|null}
     */
    loadNodeSync(nodeId) {
        if (!this.db) return null;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');

        const {params, sql} = this.getRowFilter(),
              row           = this.db.prepare(`SELECT data FROM Nodes WHERE id = ? ${sql}`).get(nodeId, ...params);

        return row ? JSON.parse(row.data) : null
    }

    /**
     * Retrieves specific isolated Graph chunks mapping immediate adjacency cleanly back resolving cache misses instantaneously.
     * Operates completely seamlessly inside strictly synchronous V8 traversal loops cleanly mapping boundaries cleanly safely!
     * Circumvents previous asynchronous initialization restrictions preventing destructive disk loop sweeps flawlessly securely dynamically mechanically internally.
     * @see Neo.ai.graph.Database#getAdjacentNodes
     * @param {String|String[]} nodeIds
     * @returns {Object} { nodes:[], edges:[] }
     */
    loadNodeVicinitySync(nodeIds) {
        if (!this.db) return { nodes: [], edges: [] };
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');
        let ids = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
        if (ids.length === 0) return {nodes: [], edges: []};

        const {params: rlsParams, sql: rlsClause} = this.getRowFilter();

        const chunkSize   = SQLITE_IN_CLAUSE_BATCH_SIZE;
        let   targetNodes = [];
        let   edges       = [];

        for (let i = 0; i < ids.length; i += chunkSize) {
            let chunk        = ids.slice(i, i + chunkSize);
            let placeholders = chunk.map(() => '?').join(',');

            const nodesStmt = this.db.prepare(`SELECT data FROM Nodes WHERE id IN (${placeholders}) ${rlsClause}`);
            targetNodes.push(...nodesStmt.all(...chunk, ...rlsParams).map(r => JSON.parse(r.data)));

            const edgesStmt   = this.db.prepare(`SELECT data FROM Edges WHERE (source IN (${placeholders}) OR target IN (${placeholders})) ${rlsClause}`);
            const edgesParams = [...chunk, ...chunk, ...rlsParams];
            edges.push(...edgesStmt.all(...edgesParams).map(r => JSON.parse(r.data)));
        }

        let adjacentIds = new Set();
        for (let e of edges) {
            if (!ids.includes(e.source)) adjacentIds.add(e.source);
            if (!ids.includes(e.target)) adjacentIds.add(e.target);
        }

        let adjacentNodes = [];
        if (adjacentIds.size > 0) {
            let adjIdsArray = Array.from(adjacentIds);
            for (let i = 0; i < adjIdsArray.length; i += chunkSize) {
                let chunk   = adjIdsArray.slice(i, i + chunkSize);
                let adjPl   = chunk.map(() => '?').join(',');
                let adjStmt = this.db.prepare(`SELECT data FROM Nodes WHERE id IN (${adjPl}) ${rlsClause}`);
                adjacentNodes.push(...adjStmt.all(...chunk, ...rlsParams).map(r => JSON.parse(r.data)));
            }
        }

        return {
            nodes: [...targetNodes, ...adjacentNodes],
            edges: edges
        };
    }

    /**
     * Legacy initialization wrapper replacing autonomous batch-all selections cleanly gracefully mapping to lazy boundaries cleanly natively.
     */
    async load() {
        if (!this.db || !this.database) return;
        if (!this.db.open) throw new Error('SQLite connection is closed (lifecycle violation).');

        // Retrieve absolute max log ID marking initialization cleanly so synchronization matches hardware efficiently internally natively.
        try {
            let maxLogQuery = this.db.prepare('SELECT MAX(log_id) as max_id FROM GraphLog').get();
            this.database.lastSyncId = maxLogQuery.max_id || 0;
        } catch (e) {}
    }
}

export default Neo.setupClass(SQLite);
