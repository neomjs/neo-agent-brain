import crypto                                                    from 'node:crypto';
import {getRecordProperties, isPlainObject, setRecordProperties} from './helpers/mailboxReadStateClassifier.mjs';

/**
 * @module ai/services/memory-core/taskAssignmentContract
 * @summary Shared Memory Core contract for server-owned A2A Task assignment, state-machine rules,
 * expiry SQL predicates, mutable-state projection, and GraphLog transition facts.
 */

/**
 * Provenance value proving that Memory Core, rather than caller-authored Task JSON,
 * assigned `task.assignee`.
 *
 * Writers persist this marker with the assignment; wake consumers require the same marker before
 * treating the nested assignee as authoritative.
 *
 * @type {String}
 */
export const TASK_ASSIGNMENT_AUTHORITY = 'memory-core.v1';

/**
 * Canonical A2A Task-state vocabulary shared by mutation and event consumers.
 * @type {ReadonlyArray<String>}
 */
export const TASK_STATES = Object.freeze([
    'Submitted', 'Working', 'InputRequired', 'Completed', 'Canceled',
    'Failed', 'Rejected', 'AuthRequired', 'Unknown', 'Expired', 'Blocked'
]);

/**
 * Canonical GraphLog `entity_type` for an immutable Task transition.
 * @type {String}
 */
export const TASK_STATE_CHANGED_ENTITY_TYPE = 'task_state_changed';

/**
 * Schema version stored inside every typed Task-transition GraphLog payload.
 * @type {String}
 */
export const TASK_STATE_CHANGED_SCHEMA_VERSION = 'task-state-change.v1';

/** @summary Task expiry, envelope, and message-projection constants shared across mailbox surfaces. */
export const TERMINAL_TASK_STATE_SET         = new Set(['Completed', 'Canceled', 'Failed', 'Rejected', 'Expired']),
             EXPIRABLE_TASK_STATES           = Object.freeze(['Submitted', 'Working', 'InputRequired']),
             EXPIRED_ASK_NOTICE_LIMIT        = 100,
             EXPIRY_NOTICE_OWED              = 'owed',
             EXPIRY_NOTICE_SENDING           = 'sending:',
             TASK_ENVELOPE_ALLOWED_FIELD_SET = new Set(['id', 'state', 'assignee', 'expiresAt', 'fallback', 'requestPublish']),
             SHARED_MESSAGE_OPTIONAL_FIELDS  = Object.freeze(['task', 'requestPublish', 'revision', 'revisions', 'publication']);

/**
 * @summary Graph-owned mutable Task and publication fields read from SQLite truth over WAL intake.
 * @type {ReadonlyArray<Object>}
 */
export const STORAGE_TASK_MUTABLE_FIELDS = Object.freeze([
    {key: 'userId',                  expr: 'user_id'},
    {key: 'sharedEntity',            kind: 'boolean'},
    {key: 'tenantId'},
    {key: 'task',                    kind: 'object', apply: 'delete'},
    {key: 'taskAssignmentAuthority',                 apply: 'delete'},
    {key: 'requestPublish',          kind: 'object', apply: 'delete'},
    {key: 'revision',                kind: 'object', apply: 'delete'},
    {key: 'revisions',               kind: 'array',  apply: 'delete'},
    {key: 'publication',             kind: 'object', apply: 'delete'},
    {key: 'revisionDigest',                          apply: 'keep'},
    {key: 'attestedRevisionDigest',                  apply: 'keep'},
    {key: 'lastModifiedAt',                          apply: 'delete'}
]);

/**
 * @summary SQLite query projecting {@link STORAGE_TASK_MUTABLE_FIELDS} for one `Nodes` row.
 * @type {String}
 */
export const STORAGE_TASK_MUTABLE_SQL = `SELECT ${STORAGE_TASK_MUTABLE_FIELDS.map(
    ({key, expr}) => `${expr || `json_extract(data, '$.properties.${key}')`} AS ${key}`
).join(', ')} FROM Nodes WHERE id = ?`;

/**
 * @summary Returns the A2A Task states the caller may move a Task to from `currentState`.
 * The transition guard admits only these states, and the refusal hint prints the same set, so the rules live in one place.
 * @param {Object} args
 * @param {String} args.currentState The Task's current state
 * @param {Boolean} args.isOriginator Whether the caller sent the Task
 * @param {Boolean} args.isAssignee Whether the caller is the Task's assignee
 * @param {Boolean} args.isHumanAssignee Whether the assignee is a human account
 * @param {Boolean} args.isRequestPublish Whether the Task carries a requestPublish payload
 * @param {Boolean} args.isPublished Whether the requestPublish publication is confirmed published
 * @returns {Set<String>} Allowed next states for the caller's roles
 */
export function allowedTaskNextStates({currentState, isOriginator, isAssignee, isHumanAssignee, isRequestPublish, isPublished}) {
    const allowed = new Set();

    if (isOriginator) {
        if (currentState === 'Submitted') allowed.add('Canceled');
        if (currentState === 'InputRequired') allowed.add('Working');
    }

    if (isAssignee) {
        if (currentState === 'Submitted') allowed.add('Working');
        if (currentState === 'Working') ['InputRequired', 'Completed', 'Failed'].forEach(state => allowed.add(state));
        // A human assignee is the one asked, so it answers in place; an agent assignee still
        // waits for its originator to resume
        if (isHumanAssignee && currentState === 'InputRequired') ['Working', 'Completed'].forEach(state => allowed.add(state));
        if (isRequestPublish && ['Submitted', 'Working', 'InputRequired'].includes(currentState)) allowed.add('Rejected');
        if (isRequestPublish && currentState === 'Submitted' && isPublished) allowed.add('Completed');
    }

    // A requestPublish Task completes only once its publication is confirmed published
    if (isRequestPublish && !isPublished) allowed.delete('Completed');

    return allowed;
}

/**
 * @summary Throws when `state` is not a member of {@link TASK_STATES}.
 * @param {*} state Candidate Task state.
 * @param {String} prefix Diagnostic prefix before the allowed-state list.
 * @throws {Error}
 */
export function assertValidTaskState(state, prefix) {
    if (!TASK_STATES.includes(state)) {
        throw new Error(`${prefix}. Must be one of: ${TASK_STATES.join(', ')}`);
    }
}

/**
 * @summary Throws a structural Task invariant error when `condition` is falsy.
 * @param {*} condition Invariant expression; truthy passes.
 * @param {String} taskId MESSAGE node id.
 * @param {String} detail Violation explanation appended after `Task ${taskId}`.
 * @throws {Error}
 */
export function assertTaskInvariant(condition, taskId, detail) {
    if (!condition) throw new Error(`Task ${taskId} ${detail}`);
}

/**
 * @summary Builds an unsuccessful optimistic-concurrency Task transition result.
 * @param {String} reason Human-readable conflict reason.
 * @param {Object} task Latest stored Task object.
 * @returns {{success: Boolean, rowsAffected: Number, reason: String, task: Object}}
 */
export function taskTransitionConflict(reason, task) {
    return {success: false, rowsAffected: 0, reason, task};
}

/**
 * @summary Normalizes an A2A `task.id` into its canonical `TASK:` wake source identifier, or `null`.
 * @param {*} rawTaskId Stored `task.id` field.
 * @returns {String|null}
 */
export function normalizeWakeTaskId(rawTaskId) {
    if (typeof rawTaskId !== 'string' || !rawTaskId.trim()) return null;
    return rawTaskId.startsWith('TASK:') ? rawTaskId : `TASK:${rawTaskId}`;
}

/**
 * @summary SQL for "this MESSAGE row is an ask to a human": addressed to a human principal and no `requestPublish`
 * Task, which keeps its own expiry rule.
 * @param {String} column The `Nodes.data` column, qualified where the statement aliases the table.
 * @returns {String}
 */
export function humanAskSql(column) {
    return `(
        json_extract(${column}, '$.properties.requestPublish') IS NULL
        AND json_extract(${column}, '$.properties.to') IN (
            SELECT id FROM Nodes
            WHERE json_extract(data, '$.label') = 'AgentIdentity' AND json_extract(data, '$.properties.accountType') = 'human'
        )
    )`;
}

/**
 * @summary SQL for a MESSAGE row's originator: the target of its `SENT_BY` edge, else the `from` it was stored with.
 * @param {String} alias The statement's alias for `Nodes`.
 * @returns {String}
 */
export function originatorSql(alias) {
    return `COALESCE(
        (SELECT target FROM Edges WHERE source = ${alias}.id AND type = 'SENT_BY' ORDER BY id ASC LIMIT 1),
        json_extract(${alias}.data, '$.properties.from')
    )`;
}

/**
 * @summary The expiry sweep's row predicate, shared by the SELECT that names the candidates and the UPDATE that
 * moves them. A non-terminal Task expires once its own `task.expiresAt` has passed (`@now`). An ask to a human
 * without a usable deadline expires once it was sent before `@humanAskCutoff`.
 * @param {String} column The `Nodes.data` column, qualified where the statement aliases the table.
 * @returns {String}
 */
export function expiredTaskSql(column) {
    return `
        json_extract(${column}, '$.label') = 'MESSAGE'
        AND json_extract(${column}, '$.properties.task.state') IN (${EXPIRABLE_TASK_STATES.map(state => `'${state}'`).join(', ')})
        AND COALESCE(json_extract(${column}, '$.properties.publication.state'), '') NOT IN ('publishing', 'unresolved')
        AND (
            datetime(json_extract(${column}, '$.properties.task.expiresAt')) < datetime(@now)
            OR (
                datetime(json_extract(${column}, '$.properties.task.expiresAt')) IS NULL
                AND datetime(json_extract(${column}, '$.properties.sentAt')) < datetime(@humanAskCutoff)
                AND ${humanAskSql(column)}
            )
        )`;
}

/**
 * @summary Parses one JSON object or array field read through SQLite `json_extract`.
 * @param {*} value SQLite value.
 * @param {String} field Property name used in diagnostics.
 * @param {String} messageId MESSAGE node id used in diagnostics.
 * @param {'object'|'array'} [kind='object'] Expected JSON container shape.
 * @returns {Object|Array|undefined}
 * @throws {Error} When a present value is not valid JSON of the expected container shape.
 */
export function parseStorageJson(value, field, messageId, kind = 'object') {
    if (value == null) return undefined;

    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch (e) {
            throw new Error(`Stored ${field} for ${messageId} is malformed JSON: ${e.message}`);
        }
    }

    const valid = kind === 'array' ? Array.isArray(parsed) : isPlainObject(parsed);
    if (!valid) {
        throw new Error(`Stored ${field} for ${messageId} must be a JSON ${kind}`);
    }

    return parsed;
}

/**
 * @summary Reads graph-owned Task state that must win over immutable send-time WAL payloads.
 * @param {Object|null|undefined} sqlite Graph SQLite handle (`db.storage.db`).
 * @param {String} messageId MESSAGE node id.
 * @returns {Object} Stored Task, assignment provenance, publication/revision fields, and transition-clock fields when present.
 */
export function readStorageTaskMutableState(sqlite, messageId) {
    if (!sqlite) return {};

    const row = sqlite.prepare(STORAGE_TASK_MUTABLE_SQL).get(messageId);
    if (!row) return {};

    const state = {};
    for (const {key, kind} of STORAGE_TASK_MUTABLE_FIELDS) {
        const raw = row[key];
        if (raw == null) continue;
        state[key] = kind === 'boolean'
            ? raw === 1 || raw === true
            : (kind === 'object' || kind === 'array')
                ? parseStorageJson(raw, key, messageId, kind)
                : raw;
    }

    return state;
}

/**
 * @summary Refreshes cached Task-owned fields from one SQLite truth snapshot without writing.
 * @param {Object} messageNode Cached MESSAGE node.
 * @param {Object} state Result from {@link readStorageTaskMutableState}.
 * @returns {void}
 */
export function applyStorageTaskMutableState(messageNode, state) {
    if (!messageNode) return;

    // Mutate the cached properties object in place. Some Graph records expose that same object
    // through both `record.get('properties')` and the compatibility `.properties` field; replacing
    // it would leave existing consumer references pinned to stale Task authority.
    const properties = getRecordProperties(messageNode);

    for (const {key, kind, apply} of STORAGE_TASK_MUTABLE_FIELDS) {
        if (!apply) continue;
        if (Object.hasOwn(state, key)) {
            properties[key] = kind === 'object'
                ? {...state[key]}
                : kind === 'array'
                    ? state[key].map(rev => ({...rev}))
                    : state[key];
        } else if (apply === 'delete') {
            delete properties[key];
        }
    }

    setRecordProperties(messageNode, properties);
}

/**
 * @summary Reads SQLite mutable Task state for one cached MESSAGE node and refreshes it if present.
 * @param {Object|null|undefined} sqlite Graph SQLite handle (`db.storage.db`).
 * @param {Object} messageNode Cached MESSAGE node.
 * @param {String} [messageId=messageNode.id] Message id.
 * @returns {void}
 */
export function refreshCachedTaskMutableState(sqlite, messageNode, messageId = messageNode.id) {
    const storedTaskState = readStorageTaskMutableState(sqlite, messageId);
    if (Object.keys(storedTaskState).length > 0) {
        applyStorageTaskMutableState(messageNode, storedTaskState);
    }
}

/**
 * @summary Copies shared optional Task, publication, wake-suppression, and concept fields onto a projected message payload.
 * @param {Object} out Target summary or detail object.
 * @param {Object} props MESSAGE node properties.
 * @param {String[]} [extraKeys=[]] Additional optional property names to copy when defined.
 * @returns {void}
 */
export function projectMessageOptionalFields(out, props, extraKeys = []) {
    for (const key of [...SHARED_MESSAGE_OPTIONAL_FIELDS, ...extraKeys]) {
        if (props[key] !== undefined) out[key] = props[key];
    }
    if (props.wakeSuppressed) out.wakeSuppressed = true;
    if (!props.retracted && Array.isArray(props.taggedConcepts) && props.taggedConcepts.length > 0) {
        out.taggedConcepts = [...props.taggedConcepts];
    }
}

/**
 * @summary Appends one immutable source-owned Task transition to GraphLog.
 *
 * The caller must invoke this helper inside the same SQLite transaction as the Task state write.
 * The payload is complete by design so wake/resync consumers never re-read the mutable MESSAGE
 * node to reconstruct historical state.
 * @param {Object} storage Graph storage adapter.
 * @param {Object} snapshot Task transition fields.
 * @returns {{eventId:String,logId:Number}}
 */
export function appendTaskStateChangeEvent(storage, snapshot) {
    return storage.appendGraphLogEvent({
        entityId : snapshot.taskId,
        eventId  : crypto.randomUUID(),
        eventType: TASK_STATE_CHANGED_ENTITY_TYPE,
        payload  : {
            schemaVersion: TASK_STATE_CHANGED_SCHEMA_VERSION,
            ...snapshot
        }
    });
}
