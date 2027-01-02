import crypto from 'node:crypto';

/**
 * @module ai/services/memory-core/helpers/sessionBindingStore
 * @summary Pure SQLite-backed logical session binding, explicit-session validation, presence gating,
 * and idempotent permanent-retirement primitives for Memory Core.
 *
 * Pure over an injected `better-sqlite3` connection: zero Neo imports, zero config reads, and zero
 * store-package imports so host-barrel import reach stays clean.
 *
 * Logical sessions live apart from ephemeral MCP HTTP transports (`Mcp-Session-Id`):
 * - **D (server binding over call-carried keys):** resolves `(owner_scope, harness_namespace, key_digest)`
 *   to one opaque Memory Core session id via atomic `INSERT OR IGNORE` + `SELECT`. Only evidence
 *   carried by the call itself resolves a save: a stamped `writerKey`, an A' conversation key, a
 *   call-carried `writerTurn` bound to its writer, or a transport proven exclusive to one
 *   conversation. Turn presence NEVER attributes a save.
 * - **Unresolved fallback:** a save with no call-carried evidence and no explicit `sessionId` mints an
 *   isolated opaque UUID recorded as `groupingStatus: 'unresolved'` and echoed back as `sessionId`
 *   so the next turn can continue via explicit C without ever joining a shared transport.
 * - **C (explicit `sessionId`):** validated inside the authenticated owner scope (never grants
 *   ownership across owners); conflicts with a verified binding return a visible conflict outcome.
 * - **E / S3 (verified retirement):** interim summaries leave `SummarizationJobs.finalized_at IS NULL`;
 *   only a verified, conversation-scoped permanent retirement (a settled sunset receipt resolved
 *   through the binding, or an explicit close) sets `finalized_at` once however often delivered.
 */

export const SINGLE_TENANT_OWNER_SCOPE         = '__single_tenant__';
export const SESSION_CONFLICT_CODE             = 'SESSION_BINDING_CONFLICT';
export const SESSION_OWNERSHIP_ERROR_CODE      = 'SESSION_OWNERSHIP_VIOLATION';
export const UNVERIFIED_RETIREMENT_REASON_CODE = 'UNVERIFIED_RETIREMENT_REASON';
export const INVALID_SESSION_ID_CODE           = 'INVALID_SESSION_ID';
export const MAX_CARRIER_KEY_CHARS             = 256;
export const MAX_WRITER_STAMP_CHARS            = 128;

export const HARNESS_NAMESPACES = Object.freeze({
    WRITER_KEY         : 'writer-key',
    A_PRIME            : 'a-prime',
    CODEX_THREAD       : 'codex-thread',
    CODEX_SESSION_TREE : 'codex-session-tree',
    EXCLUSIVE_TRANSPORT: 'exclusive-transport'
});

export const VERIFIED_RETIREMENT_REASONS = Object.freeze(new Set([
    'explicit-close',
    'settled-sunset-receipt'
]));

const SUNSET_HANDOVER_TAG = 'sunset-protocol-handover';
const CONTROL_CHAR_RE     = /[\u0000-\u001f\u007f]/;
const NAMESPACE_SAFE_RE   = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/**
 * @summary Normalizes an identity token by trimming and stripping a single leading `@`.
 * @param {*} value
 * @returns {String|null}
 */
function normalizeIdentityToken(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

/**
 * @summary Validates a bounded non-empty string key free of ASCII control characters.
 * @param {*} value
 * @param {Number} [maxChars=MAX_CARRIER_KEY_CHARS]
 * @returns {String|null}
 */
function normalizeBoundedString(value, maxChars = MAX_CARRIER_KEY_CHARS) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > maxChars || CONTROL_CHAR_RE.test(trimmed)) return null;
    return trimmed;
}

/**
 * @summary Normalizes a harness namespace token to a safe lowercase identifier.
 * @param {*} value
 * @returns {String|null}
 */
function normalizeHarnessNamespace(value) {
    const trimmed = normalizeBoundedString(value, 64);
    if (!trimmed || !NAMESPACE_SAFE_RE.test(trimmed)) return null;
    return trimmed.toLowerCase();
}

/**
 * @summary Checks whether a table exists in the given open SQLite database.
 * @param {Object|null|undefined} db
 * @param {String} tableName
 * @returns {Boolean}
 */
function hasTable(db, tableName) {
    if (!db?.open) return false;
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName));
}

/**
 * @summary Checks whether a column exists on an existing SQLite table.
 * @param {Object|null|undefined} db
 * @param {String} tableName
 * @param {String} columnName
 * @returns {Boolean}
 */
function hasColumn(db, tableName, columnName) {
    if (!hasTable(db, tableName)) return false;
    return db.prepare(`PRAGMA table_info(${tableName})`).all().some(col => col.name === columnName);
}

/**
 * @summary Checks whether a concept tag list contains the target slug (bare or tenant-qualified).
 * @param {String[]|undefined} tags
 * @param {String} slug
 * @returns {Boolean}
 */
function hasConceptTag(tags, slug) {
    return Array.isArray(tags) && tags.some(tag => tag === slug || (typeof tag === 'string' && tag.endsWith(`::${slug}`)));
}

/**
 * @summary Derives the authenticated owner scope solely from server-established request context.
 * Never reads caller-supplied tool arguments (`agent`, `sessionId`, `writerKey`).
 * @param {Object|null|undefined} [context] Active RequestContextService store.
 * @returns {String} Canonical owner scope, or {@link SINGLE_TENANT_OWNER_SCOPE} for unauthenticated single-tenant calls.
 */
export function resolveOwnerScope(context = {}) {
    const tenant    = normalizeIdentityToken(context?.tenantId);
    const principal = normalizeIdentityToken(context?.userId) || normalizeIdentityToken(context?.agentIdentityNodeId);

    if (tenant && principal && tenant !== principal) {
        return `${tenant}::${principal}`;
    }

    return principal || tenant || SINGLE_TENANT_OWNER_SCOPE;
}

/**
 * @summary Computes the server-side SHA-256 binding key digest over `(ownerScope, harnessNamespace, rawKey)`.
 * Guarantees raw A' carrier values and client keys never persist verbatim in SQLite or caches.
 * @param {String} ownerScope
 * @param {String} harnessNamespace
 * @param {String} rawKey
 * @returns {String} Lowercase 64-character hex SHA-256 digest.
 */
export function computeSessionKeyDigest(ownerScope, harnessNamespace, rawKey) {
    return crypto
        .createHash('sha256')
        .update(`${ownerScope}\n${harnessNamespace}\n${rawKey}`)
        .digest('hex');
}

/**
 * @summary Extracts an A' per-call conversation key from request context or MCP `params._meta`.
 * Thread-level keys win over session-tree root keys so forks sharing a root stay distinct.
 * @param {Object|null|undefined} context Request context carrying optional `conversationKey` or `callMeta`.
 * @returns {{harnessNamespace: String, rawKey: String, evidenceSource: 'a-prime'}|null}
 */
export function extractAPrimeCarrier(context) {
    if (!context || typeof context !== 'object') return null;

    const directKey = normalizeBoundedString(context.conversationKey);
    if (directKey) {
        return {
            harnessNamespace: normalizeHarnessNamespace(context.harnessNamespace) || HARNESS_NAMESPACES.A_PRIME,
            rawKey          : directKey,
            evidenceSource  : 'a-prime'
        };
    }

    const meta = context.callMeta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;

    const explicitMetaKey = normalizeBoundedString(meta['neo/conversationKey']);
    if (explicitMetaKey) {
        return {
            harnessNamespace: normalizeHarnessNamespace(meta['neo/harnessNamespace']) || HARNESS_NAMESPACES.A_PRIME,
            rawKey          : explicitMetaKey,
            evidenceSource  : 'a-prime'
        };
    }

    const candidates = [
        [HARNESS_NAMESPACES.CODEX_THREAD, ['openai/threadId', 'codex/threadId', 'codex/thread_id', 'threadId', 'thread_id']],
        [HARNESS_NAMESPACES.A_PRIME, ['openai/session', 'openai/conversationId', 'conversationId', 'conversation_id']],
        [HARNESS_NAMESPACES.CODEX_SESSION_TREE, ['codex/sessionTreeId', 'codex/session_tree_id', 'sessionTreeId', 'session_tree_id']]
    ];

    for (const [namespace, keys] of candidates) {
        for (const key of keys) {
            const val = normalizeBoundedString(meta[key]);
            if (val) {
                return {
                    harnessNamespace: namespace,
                    rawKey          : val,
                    evidenceSource  : 'a-prime'
                };
            }
        }
    }

    return null;
}

/**
 * @summary Resolves a call-carried `writerTurn` reference to its bound `writerKey` within `ownerScope`.
 *
 * Looks up ONLY the exact turn id carried on this call inside the authenticated owner scope.
 * Never scans active or fresh turn-presence intervals by recency.
 * @param {Object|null|undefined} db Open better-sqlite3 handle.
 * @param {Object} options
 * @param {String} options.ownerScope Authenticated owner scope.
 * @param {String|null|undefined} [options.agentIdentity] Bound `@<identity>` node id when available.
 * @param {String|null|undefined} options.writerTurn Call-carried turn reference.
 * @returns {String|null} Valid bound `writerKey`, or `null` when unbound.
 */
export function resolveBoundTurnWriterKey(db, {ownerScope, agentIdentity, writerTurn} = {}) {
    const turnId = normalizeBoundedString(writerTurn, MAX_WRITER_STAMP_CHARS);
    if (!turnId || !hasTable(db, 'Nodes')) return null;

    const candidateIdentity = agentIdentity
        || (ownerScope && ownerScope !== SINGLE_TENANT_OWNER_SCOPE && !ownerScope.includes('::') ? `@${ownerScope}` : null);

    if (candidateIdentity) {
        const nodeId = `AGENT_TURN_PRESENCE:${candidateIdentity}:${turnId}`;
        const row    = db.prepare('SELECT data FROM Nodes WHERE id = ? LIMIT 1').get(nodeId);

        if (row?.data) {
            try {
                const props       = JSON.parse(row.data)?.properties || {};
                const rowOwner    = normalizeIdentityToken(props.userId) || normalizeIdentityToken(props.agentIdentity);
                const ownerMatches = ownerScope === SINGLE_TENANT_OWNER_SCOPE
                    || rowOwner === ownerScope
                    || ownerScope.endsWith(`::${rowOwner}`);

                if (ownerMatches) {
                    const key = normalizeBoundedString(props.writerKey, MAX_WRITER_STAMP_CHARS);
                    if (key) return key;
                }
            } catch {
                // Ignore corrupt JSON and fall through cleanly.
            }
        }
    }

    if (ownerScope !== SINGLE_TENANT_OWNER_SCOPE) {
        const principal = ownerScope.includes('::') ? ownerScope.split('::').at(-1) : ownerScope;
        const rows      = db.prepare(`
            SELECT DISTINCT json_extract(data, '$.properties.writerKey') AS writerKey
            FROM Nodes
            WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
              AND json_extract(data, '$.properties.writerTurn') = ?
              AND json_extract(data, '$.properties.writerKey') IS NOT NULL
              AND (
                  json_extract(data, '$.properties.userId') = ?
                  OR json_extract(data, '$.properties.agentIdentity') = ?
              )
        `).all(turnId, principal, `@${principal}`)
            .map(row => normalizeBoundedString(row.writerKey, MAX_WRITER_STAMP_CHARS))
            .filter(Boolean);

        if (rows.length === 1) return rows[0];
    }

    return null;
}

/**
 * @summary Extracts the highest-precedence call-carried evidence for logical session resolution.
 * Never consults turn presence intervals for attribution.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String|null|undefined} [options.writerKey]
 * @param {String|null|undefined} [options.writerTurn]
 * @param {Object|null|undefined} [options.context]
 * @param {Function} [options.isTransportMultiConversation]
 * @returns {{ownerScope: String, harnessNamespace: String, rawKey: String, evidenceSource: String}|null}
 */
export function extractCallEvidence(db, {
    writerKey,
    writerTurn,
    context = {},
    isTransportMultiConversation
} = {}) {
    const ownerScope = resolveOwnerScope(context);

    const validWriterKey = normalizeBoundedString(writerKey, MAX_WRITER_STAMP_CHARS);
    if (validWriterKey) {
        return {
            ownerScope,
            harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
            rawKey          : validWriterKey,
            evidenceSource  : 'writer-key'
        };
    }

    const aPrime = extractAPrimeCarrier(context);
    if (aPrime) {
        return {
            ownerScope,
            ...aPrime
        };
    }

    const boundWriterKey = resolveBoundTurnWriterKey(db, {
        ownerScope,
        agentIdentity: context?.agentIdentityNodeId,
        writerTurn
    });
    if (boundWriterKey) {
        return {
            ownerScope,
            harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
            rawKey          : boundWriterKey,
            evidenceSource  : 'bound-turn-ref'
        };
    }

    const transportId = normalizeBoundedString(context?.sessionId);
    if (context?.transportExclusive === true && transportId && !isTransportMultiConversation?.(transportId)) {
        return {
            ownerScope,
            harnessNamespace: HARNESS_NAMESPACES.EXCLUSIVE_TRANSPORT,
            rawKey          : transportId,
            evidenceSource  : 'exclusive-transport'
        };
    }

    return null;
}

/**
 * @summary Read-only lookup of a binding in `SessionBindings` (never mints).
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.harnessNamespace
 * @param {String} options.rawKey
 * @param {Map<String, String>} [options.fallbackMap]
 * @returns {{sessionId: String, keyDigest: String}|null}
 */
export function lookupSessionBinding(db, {ownerScope, harnessNamespace, rawKey, fallbackMap} = {}) {
    const keyDigest = computeSessionKeyDigest(ownerScope, harnessNamespace, rawKey);

    if (hasTable(db, 'SessionBindings')) {
        const row = db.prepare(`
            SELECT session_id
            FROM SessionBindings
            WHERE owner_scope = ? AND harness_namespace = ? AND key_digest = ?
            LIMIT 1
        `).get(ownerScope, harnessNamespace, keyDigest);

        if (row?.session_id) {
            return {sessionId: row.session_id, keyDigest};
        }
    }

    if (fallbackMap) {
        const cacheKey = `${ownerScope}\n${harnessNamespace}\n${keyDigest}`;
        const cached   = fallbackMap.get(cacheKey);
        if (cached) return {sessionId: cached, keyDigest};
    }

    return null;
}

/**
 * @summary Atomically resolves or mints one opaque Memory Core session id for
 * `(ownerScope, harnessNamespace, keyDigest)` using `INSERT OR IGNORE` + `SELECT`.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.harnessNamespace
 * @param {String} options.rawKey
 * @param {String|null} [options.preferredSessionId=null] Optional explicit session id validated inside `ownerScope`.
 * @param {Number} [options.now=Date.now()]
 * @param {Map<String, String>} [options.fallbackMap] Process-local degraded fallback when SQLite is closed.
 * @returns {{sessionId: String, created: Boolean, keyDigest: String}}
 */
export function ensureSessionBinding(db, {
    ownerScope,
    harnessNamespace,
    rawKey,
    preferredSessionId = null,
    now = Date.now(),
    fallbackMap
} = {}) {
    const keyDigest          = computeSessionKeyDigest(ownerScope, harnessNamespace, rawKey);
    const candidateSessionId = preferredSessionId || crypto.randomUUID();

    if (hasTable(db, 'SessionBindings')) {
        const info = db.prepare(`
            INSERT OR IGNORE INTO SessionBindings (
                owner_scope, harness_namespace, key_digest, session_id, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(ownerScope, harnessNamespace, keyDigest, candidateSessionId, now, now);

        const row = db.prepare(`
            SELECT session_id
            FROM SessionBindings
            WHERE owner_scope = ? AND harness_namespace = ? AND key_digest = ?
            LIMIT 1
        `).get(ownerScope, harnessNamespace, keyDigest);

        return {
            sessionId: row.session_id,
            created  : info.changes > 0,
            keyDigest
        };
    }

    const cacheKey = `${ownerScope}\n${harnessNamespace}\n${keyDigest}`;
    if (fallbackMap) {
        const existing = fallbackMap.get(cacheKey);
        if (existing) return {sessionId: existing, created: false, keyDigest};
        fallbackMap.set(cacheKey, candidateSessionId);
    }

    return {
        sessionId: candidateSessionId,
        created  : true,
        keyDigest
    };
}

/**
 * @summary Validates that an explicit `sessionId` does not violate cross-owner exclusivity.
 * Always rejects when `sessionId` is bound in `SessionBindings` to a different `owner_scope`.
 * When `includeUnboundMemories` is true (sunset handover `originSessionId` attribution and
 * verified retirement paths), also rejects when unbound `AGENT_MEMORY` rows belong to another
 * owner; `add_memory` leaves this false so distinct tenants may write unbound explicit sessions
 * under their own authenticated `req.auth` `userId` without granting cross-tenant ownership.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.sessionId
 * @param {Boolean} [options.includeUnboundMemories=false]
 * @returns {{ok: Boolean, code?: String, error?: String, message?: String, owner?: String}}
 */
export function validateExplicitSessionOwnership(db, {ownerScope, sessionId, includeUnboundMemories = false} = {}) {
    const normalizedId = normalizeBoundedString(sessionId, MAX_WRITER_STAMP_CHARS);
    if (!normalizedId) {
        return {
            ok     : false,
            code   : INVALID_SESSION_ID_CODE,
            error  : 'Invalid sessionId',
            message: 'Explicit sessionId must be a non-empty bounded string without control characters.'
        };
    }

    if (!ownerScope || ownerScope === SINGLE_TENANT_OWNER_SCOPE) {
        return {ok: true};
    }

    if (hasTable(db, 'SessionBindings')) {
        const bindingOwners = db.prepare(`
            SELECT DISTINCT owner_scope
            FROM SessionBindings
            WHERE session_id = ?
        `).all(normalizedId).map(row => row.owner_scope).filter(Boolean);

        const foreignBindingOwner = bindingOwners.find(owner =>
            owner !== ownerScope && owner !== SINGLE_TENANT_OWNER_SCOPE
        );

        if (foreignBindingOwner) {
            return {
                ok     : false,
                code   : SESSION_OWNERSHIP_ERROR_CODE,
                error  : 'Session ownership violation',
                message: `Explicit sessionId '${normalizedId}' is bound to another owner scope and cannot be joined.`,
                owner  : foreignBindingOwner
            };
        }
    }

    if (includeUnboundMemories && hasTable(db, 'Nodes')) {
        const principal    = ownerScope.includes('::') ? ownerScope.split('::').at(-1) : ownerScope;
        const memoryOwners = db.prepare(`
            SELECT DISTINCT COALESCE(
                json_extract(data, '$.properties.userId'),
                LTRIM(json_extract(data, '$.properties.agentIdentity'), '@')
            ) AS owner
            FROM Nodes
            WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
              AND json_extract(data, '$.properties.sessionId') = ?
        `).all(normalizedId)
            .map(row => normalizeIdentityToken(row.owner))
            .filter(owner => Boolean(owner) && owner !== 'shared');

        const foreignMemoryOwner = memoryOwners.find(owner =>
            owner !== principal && owner !== ownerScope
        );

        if (foreignMemoryOwner) {
            return {
                ok     : false,
                code   : SESSION_OWNERSHIP_ERROR_CODE,
                error  : 'Session ownership violation',
                message: `Explicit sessionId '${normalizedId}' belongs to another owner and cannot be joined.`,
                owner  : foreignMemoryOwner
            };
        }
    }

    return {ok: true};
}

/**
 * @summary Checks whether `sessionId` is already bound in `SessionBindings` to a different conversation
 * key within the same owner scope.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.sessionId
 * @param {String} options.harnessNamespace
 * @param {String} options.keyDigest
 * @returns {Boolean}
 */
function isSessionBoundToOtherConversation(db, {ownerScope, sessionId, harnessNamespace, keyDigest}) {
    if (!hasTable(db, 'SessionBindings')) return false;

    const existing = db.prepare(`
        SELECT harness_namespace, key_digest
        FROM SessionBindings
        WHERE owner_scope = ? AND session_id = ?
        LIMIT 1
    `).get(ownerScope, sessionId);

    if (!existing) return false;

    return existing.harness_namespace !== harnessNamespace || existing.key_digest !== keyDigest;
}

/**
 * @summary Resolves the logical Memory Core session id for `add_memory` (AC-1, AC-2, AC-3).
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String|null|undefined} [options.explicitSessionId]
 * @param {String|null|undefined} [options.writerKey]
 * @param {String|null|undefined} [options.writerTurn]
 * @param {Object|null|undefined} [options.context]
 * @param {Number} [options.now=Date.now()]
 * @param {Map<String, String>} [options.fallbackMap]
 * @param {Function} [options.isTransportMultiConversation]
 * @param {Function} [options.onTransportConversation]
 * @returns {Object} Either `{sessionId, groupingStatus, groupingMetadata, evidenceSource}` or a structured conflict/ownership error envelope.
 */
export function resolveSessionForMemoryWrite(db, {
    explicitSessionId,
    writerKey,
    writerTurn,
    context = {},
    now = Date.now(),
    fallbackMap,
    isTransportMultiConversation,
    onTransportConversation
} = {}) {
    const ownerScope = resolveOwnerScope(context);
    const evidence   = extractCallEvidence(db, {writerKey, writerTurn, context, isTransportMultiConversation});

    if (evidence && evidence.evidenceSource !== 'exclusive-transport' && context?.sessionId) {
        onTransportConversation?.(
            context.sessionId,
            computeSessionKeyDigest(evidence.ownerScope, evidence.harnessNamespace, evidence.rawKey)
        );
    }

    if (explicitSessionId !== undefined && explicitSessionId !== null && explicitSessionId !== '') {
        const ownership = validateExplicitSessionOwnership(db, {ownerScope, sessionId: explicitSessionId});
        if (!ownership.ok) {
            return {
                error    : ownership.error,
                message  : ownership.message,
                code     : ownership.code,
                sessionId: explicitSessionId
            };
        }

        const normalizedExplicit = String(explicitSessionId).trim();

        if (evidence) {
            const keyDigest = computeSessionKeyDigest(evidence.ownerScope, evidence.harnessNamespace, evidence.rawKey);
            const existing  = lookupSessionBinding(db, {...evidence, fallbackMap});

            if (existing && existing.sessionId !== normalizedExplicit) {
                return {
                    error         : 'Session binding conflict',
                    message       : `Explicit sessionId '${normalizedExplicit}' conflicts with the verified binding '${existing.sessionId}' for this conversation.`,
                    code          : SESSION_CONFLICT_CODE,
                    sessionId     : normalizedExplicit,
                    boundSessionId: existing.sessionId,
                    evidenceSource: evidence.evidenceSource
                };
            }

            if (isSessionBoundToOtherConversation(db, {
                ownerScope      : evidence.ownerScope,
                sessionId       : normalizedExplicit,
                harnessNamespace: evidence.harnessNamespace,
                keyDigest
            })) {
                return {
                    error         : 'Session binding conflict',
                    message       : `Explicit sessionId '${normalizedExplicit}' is already bound to a different conversation in this owner scope.`,
                    code          : SESSION_CONFLICT_CODE,
                    sessionId     : normalizedExplicit,
                    boundSessionId: normalizedExplicit,
                    evidenceSource: evidence.evidenceSource
                };
            }

            const ensured = ensureSessionBinding(db, {
                ...evidence,
                preferredSessionId: normalizedExplicit,
                now,
                fallbackMap
            });

            if (ensured.sessionId !== normalizedExplicit) {
                return {
                    error         : 'Session binding conflict',
                    message       : `Explicit sessionId '${normalizedExplicit}' conflicts with the verified binding '${ensured.sessionId}' for this conversation.`,
                    code          : SESSION_CONFLICT_CODE,
                    sessionId     : normalizedExplicit,
                    boundSessionId: ensured.sessionId,
                    evidenceSource: evidence.evidenceSource
                };
            }

            return {
                sessionId       : ensured.sessionId,
                groupingStatus  : 'bound',
                groupingMetadata: {},
                evidenceSource  : evidence.evidenceSource
            };
        }

        return {
            sessionId       : normalizedExplicit,
            groupingStatus  : 'explicit',
            groupingMetadata: {},
            evidenceSource  : 'explicit'
        };
    }

    if (evidence) {
        const ensured = ensureSessionBinding(db, {...evidence, now, fallbackMap});
        return {
            sessionId       : ensured.sessionId,
            groupingStatus  : 'bound',
            groupingMetadata: {},
            evidenceSource  : evidence.evidenceSource
        };
    }

    // AC-2: no call-carried evidence and no explicit id -> isolated opaque id marked unresolved,
    // echoed back as `sessionId` for Option C continuation; never joins a shared transport.
    return {
        sessionId       : crypto.randomUUID(),
        groupingStatus  : 'unresolved',
        groupingMetadata: {groupingStatus: 'unresolved'},
        evidenceSource  : null
    };
}

/**
 * @summary Resolves the server-owned logical `sessionId` for `add_message` (AC-6 / S1).
 * Uses the same call-carried binding as `add_memory`. Returns `null` without verified evidence so
 * Option C callers keep their owner-validated `originSessionId` instead of a respawned transport id.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @returns {String|null}
 */
export function resolveServerSessionIdForMessage(db, {
    writerKey,
    writerTurn,
    context = {},
    now = Date.now(),
    fallbackMap,
    isTransportMultiConversation,
    onTransportConversation
} = {}) {
    const evidence = extractCallEvidence(db, {writerKey, writerTurn, context, isTransportMultiConversation});
    if (!evidence) return null;

    if (evidence.evidenceSource !== 'exclusive-transport' && context?.sessionId) {
        onTransportConversation?.(
            context.sessionId,
            computeSessionKeyDigest(evidence.ownerScope, evidence.harnessNamespace, evidence.rawKey)
        );
    }

    return ensureSessionBinding(db, {...evidence, now, fallbackMap}).sessionId;
}

/**
 * @summary Read-only logical session lookup for `HealthService` (AC-6 / S1).
 * Returns the bound logical session id when call-carried or exclusive-transport evidence matches an
 * existing binding, or `null` when unbound. Never mints and never consults turn presence.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @returns {String|null}
 */
export function resolveLogicalSessionId(db, {
    writerKey,
    writerTurn,
    context = {},
    fallbackMap,
    isTransportMultiConversation
} = {}) {
    const evidence = extractCallEvidence(db, {writerKey, writerTurn, context, isTransportMultiConversation});
    if (!evidence) return null;

    return lookupSessionBinding(db, {...evidence, fallbackMap})?.sessionId ?? null;
}

/**
 * @summary Resolves the set of logical Memory Core session ids that currently hold a fresh
 * `AGENT_TURN_PRESENCE` interval (AC-4). Used ONLY to defer summarization until quiet, NEVER to
 * attribute a write.
 * @param {Object|null|undefined} db
 * @param {Object} [options]
 * @param {Number|Date|String} [options.now=Date.now()]
 * @returns {Set<String>}
 */
export function getFreshTurnPresenceSessionIds(db, {now = Date.now()} = {}) {
    const active = new Set();
    if (!hasTable(db, 'Nodes')) return active;

    const nowMs = typeof now === 'number' ? now : Date.parse(now);
    if (!Number.isFinite(nowMs)) return active;

    const nowIso = new Date(nowMs).toISOString();
    const rows   = db.prepare(`
        SELECT json_extract(data, '$.properties.agentIdentity') AS agentIdentity,
               json_extract(data, '$.properties.userId')        AS userId,
               json_extract(data, '$.properties.writerKey')     AS writerKey,
               json_extract(data, '$.properties.sessionId')     AS sessionId,
               json_extract(data, '$.properties.freshUntil')    AS freshUntil
        FROM Nodes
        WHERE json_extract(data, '$.label') = 'AGENT_TURN_PRESENCE'
          AND COALESCE(json_extract(data, '$.properties.status'), 'active') = 'active'
          AND COALESCE(json_extract(data, '$.properties.expiresAt'), '9') > ?
    `).all(nowIso);

    for (const row of rows) {
        const freshUntilMs = row.freshUntil ? Date.parse(row.freshUntil) : NaN;
        if (!Number.isFinite(freshUntilMs) || freshUntilMs <= nowMs) continue;

        if (typeof row.sessionId === 'string' && row.sessionId) {
            active.add(row.sessionId);
        }

        const key = normalizeBoundedString(row.writerKey, MAX_WRITER_STAMP_CHARS);
        if (key) {
            const ownerScope = resolveOwnerScope({
                userId             : row.userId,
                agentIdentityNodeId: row.agentIdentity
            });
            const bound = lookupSessionBinding(db, {
                ownerScope,
                harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
                rawKey          : key
            });
            if (bound?.sessionId) {
                active.add(bound.sessionId);
            }
        }
    }

    return active;
}

/**
 * @summary Returns true when `sessionId` currently holds a fresh `AGENT_TURN_PRESENCE` interval.
 * @param {Object|null|undefined} db
 * @param {String} sessionId
 * @param {Object} [options]
 * @param {Number|Date|String} [options.now=Date.now()]
 * @returns {Boolean}
 */
export function hasFreshTurnPresenceForSession(db, sessionId, {now = Date.now()} = {}) {
    if (!sessionId) return false;
    return getFreshTurnPresenceSessionIds(db, {now}).has(sessionId);
}

/**
 * @summary Returns true when `SummarizationJobs.finalized_at` is set for `sessionId`.
 * @param {Object|null|undefined} db
 * @param {String} sessionId
 * @returns {Boolean}
 */
export function isSessionFinalized(db, sessionId) {
    if (!sessionId || !hasColumn(db, 'SummarizationJobs', 'finalized_at')) return false;
    const row = db.prepare('SELECT finalized_at FROM SummarizationJobs WHERE session_id = ? LIMIT 1').get(sessionId);
    return row?.finalized_at != null;
}

/**
 * @summary Returns the set of logical session ids whose `SummarizationJobs.finalized_at` is set.
 * @param {Object|null|undefined} db
 * @returns {Set<String>}
 */
export function getFinalizedSessionIds(db) {
    if (!hasColumn(db, 'SummarizationJobs', 'finalized_at')) return new Set();
    return new Set(
        db.prepare('SELECT session_id FROM SummarizationJobs WHERE finalized_at IS NOT NULL')
            .pluck()
            .all()
    );
}

/**
 * @summary Atomically stamps `SummarizationJobs.finalized_at` for a verified permanent retirement (AC-5 / S3).
 *
 * Idempotent: once `finalized_at` is stamped, repeated deliveries leave the row untouched
 * (`alreadyFinalized: true`), preventing duplicate finalization passes. On first delivery, an
 * interim `completed` summary row is reopened to `pending` with its interim receipt cleared so the
 * final summary captures all latest writes once.
 * @param {Object|null|undefined} db
 * @param {String} sessionId
 * @param {Object} [options]
 * @param {Number} [options.now=Date.now()]
 * @param {Boolean} [options.reopenCompleted=true]
 * @returns {{sessionId: String, finalized: Boolean, alreadyFinalized: Boolean, finalizedAt: Number|null, queuedForFinalSummary: Boolean}}
 */
export function finalizeLogicalSession(db, sessionId, {now = Date.now(), reopenCompleted = true} = {}) {
    if (!sessionId || !hasColumn(db, 'SummarizationJobs', 'finalized_at')) {
        return {sessionId, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false};
    }

    const stamp = Number(now);

    return db.transaction(() => {
        const existing = db.prepare(`
            SELECT status, finalized_at
            FROM SummarizationJobs
            WHERE session_id = ?
            LIMIT 1
        `).get(sessionId);

        if (existing?.finalized_at != null) {
            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : true,
                finalizedAt          : Number(existing.finalized_at),
                queuedForFinalSummary: false
            };
        }

        if (!existing) {
            db.prepare(`
                INSERT INTO SummarizationJobs (session_id, status, lease_token, expires_at, retry_count, finalized_at)
                VALUES (?, 'pending', NULL, NULL, 0, ?)
            `).run(sessionId, stamp);

            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : false,
                finalizedAt          : stamp,
                queuedForFinalSummary: true
            };
        }

        if (existing.status === 'in_progress') {
            db.prepare(`
                UPDATE SummarizationJobs
                SET finalized_at = ?
                WHERE session_id = ? AND finalized_at IS NULL
            `).run(stamp, sessionId);

            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : false,
                finalizedAt          : stamp,
                queuedForFinalSummary: false
            };
        }

        if (existing.status === 'completed' && reopenCompleted) {
            db.prepare(`
                UPDATE SummarizationJobs
                SET status                  = 'pending',
                    lease_token             = NULL,
                    expires_at              = NULL,
                    result_envelope         = NULL,
                    result_encoding         = NULL,
                    result_staged_at        = NULL,
                    result_acknowledged_at  = NULL,
                    result_last_replayed_at = NULL,
                    finalized_at            = ?
                WHERE session_id = ? AND finalized_at IS NULL
            `).run(stamp, sessionId);

            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : false,
                finalizedAt          : stamp,
                queuedForFinalSummary: true
            };
        }

        db.prepare(`
            UPDATE SummarizationJobs
            SET status       = CASE WHEN status = 'failed' THEN 'pending' ELSE status END,
                lease_token  = CASE WHEN status = 'failed' THEN NULL ELSE lease_token END,
                expires_at   = CASE WHEN status = 'failed' THEN NULL ELSE expires_at END,
                finalized_at = ?
            WHERE session_id = ? AND finalized_at IS NULL
        `).run(stamp, sessionId);

        return {
            sessionId,
            finalized            : true,
            alreadyFinalized     : false,
            finalizedAt          : stamp,
            queuedForFinalSummary: existing.status !== 'completed'
        };
    })();
}

/**
 * @summary Resolves and idempotently finalizes the retired logical session named by a settled
 * sunset handover receipt (`sessionRotation.state === 'completed'`).
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.identity Canonical seat identity (`@<identity>` or bare).
 * @param {String} options.receiptId Handover message node id (`MESSAGE:...`).
 * @param {String|null} [options.fallbackSessionId=null] Fallback `oldSessionId` when the receipt carried no `writerKey`.
 * @param {String|null} [options.excludedSessionId=null] Successor session id that must never be retired by mistake.
 * @param {Number} [options.now=Date.now()]
 * @returns {{sessionId: String|null, finalized: Boolean, alreadyFinalized: Boolean, finalizedAt: Number|null, queuedForFinalSummary: Boolean, reason?: String}}
 */
export function retireSessionFromSettledSunsetReceipt(db, {
    identity,
    receiptId,
    fallbackSessionId = null,
    excludedSessionId = null,
    now = Date.now()
} = {}) {
    if (!hasTable(db, 'Nodes') || !receiptId) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'missing-receipt'};
    }

    const ownerScope = normalizeIdentityToken(identity);
    const row        = db.prepare('SELECT data FROM Nodes WHERE id = ? LIMIT 1').get(receiptId);
    if (!row?.data) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'receipt-not-found'};
    }

    let props;
    try {
        props = JSON.parse(row.data)?.properties || {};
    } catch {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'corrupt-receipt'};
    }

    const fromOwner = normalizeIdentityToken(props.from);
    const toOwner   = normalizeIdentityToken(props.to);

    if (!fromOwner || fromOwner !== toOwner || (ownerScope && fromOwner !== ownerScope)) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'owner-mismatch'};
    }

    if (!hasConceptTag(props.taggedConcepts, SUNSET_HANDOVER_TAG)) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'not-sunset-handover'};
    }

    if (props.sessionRotation?.state !== 'completed') {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'receipt-not-settled'};
    }

    const effectiveOwner = ownerScope || fromOwner;
    let targetSessionId  = null;

    const receiptWriterKey = normalizeBoundedString(props.writerKey, MAX_WRITER_STAMP_CHARS);
    if (receiptWriterKey) {
        targetSessionId = lookupSessionBinding(db, {
            ownerScope      : effectiveOwner,
            harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
            rawKey          : receiptWriterKey
        })?.sessionId ?? null;
    }

    if (!targetSessionId) {
        const candidate = normalizeBoundedString(
            props.originSessionId || props.sessionRotation?.oldSessionId || fallbackSessionId,
            MAX_WRITER_STAMP_CHARS
        );
        if (candidate && candidate !== excludedSessionId) {
            if (validateExplicitSessionOwnership(db, {
                ownerScope            : effectiveOwner,
                sessionId             : candidate,
                includeUnboundMemories: true
            }).ok) {
                targetSessionId = candidate;
            }
        }
    }

    if (!targetSessionId || targetSessionId === excludedSessionId) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'session-unresolved'};
    }

    return finalizeLogicalSession(db, targetSessionId, {now});
}

/**
 * @summary Verifies and applies a conversation-scoped permanent retirement (AC-5 / S3).
 * Refuses non-retirement lifecycle events (`stop`, `presence-expiry`, `session-end`, `transport-close`).
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} [options.reason='explicit-close']
 * @param {String|null} [options.sessionId=null]
 * @param {String|null} [options.writerKey=null]
 * @param {String|null} [options.conversationKey=null]
 * @param {String|null} [options.harnessNamespace=null]
 * @param {String|null} [options.receiptId=null]
 * @param {Object} [options.context={}]
 * @param {Number} [options.now=Date.now()]
 * @returns {Object}
 */
export function retireVerifiedSession(db, {
    reason = 'explicit-close',
    sessionId = null,
    writerKey = null,
    conversationKey = null,
    harnessNamespace = null,
    receiptId = null,
    context = {},
    now = Date.now()
} = {}) {
    if (!VERIFIED_RETIREMENT_REASONS.has(reason)) {
        return {
            finalized: false,
            error    : 'Unverified retirement reason',
            message  : `Lifecycle signal '${String(reason)}' cannot finalize a logical session; only a verified settled sunset receipt or explicit close may set finalized_at.`,
            code     : UNVERIFIED_RETIREMENT_REASON_CODE
        };
    }

    const ownerScope = resolveOwnerScope(context);

    if (reason === 'settled-sunset-receipt') {
        const retired = retireSessionFromSettledSunsetReceipt(db, {
            identity         : context?.agentIdentityNodeId || context?.userId || (ownerScope === SINGLE_TENANT_OWNER_SCOPE ? null : ownerScope),
            receiptId,
            fallbackSessionId: sessionId,
            now
        });

        if (!retired.finalized) {
            return {
                finalized: false,
                error    : 'Unverified sunset retirement',
                message  : `Sunset receipt '${String(receiptId)}' could not be verified as a settled retirement (${retired.reason}).`,
                code     : UNVERIFIED_RETIREMENT_REASON_CODE
            };
        }

        return {
            success              : true,
            sessionId            : retired.sessionId,
            finalized            : true,
            alreadyFinalized     : retired.alreadyFinalized,
            finalizedAt          : new Date(retired.finalizedAt).toISOString(),
            queuedForFinalSummary: retired.queuedForFinalSummary
        };
    }

    const mergedContext = conversationKey
        ? {...context, conversationKey, ...(harnessNamespace ? {harnessNamespace} : {})}
        : context;
    const evidence = extractCallEvidence(db, {writerKey, context: mergedContext});
    const bound    = evidence ? lookupSessionBinding(db, evidence) : null;

    if (sessionId) {
        const ownership = validateExplicitSessionOwnership(db, {
            ownerScope,
            sessionId,
            includeUnboundMemories: true
        });
        if (!ownership.ok) {
            return {
                finalized: false,
                error    : ownership.error,
                message  : ownership.message,
                code     : ownership.code,
                sessionId
            };
        }

        const normalized = String(sessionId).trim();
        if (bound && bound.sessionId !== normalized) {
            return {
                finalized     : false,
                error         : 'Session binding conflict',
                message       : `Explicit sessionId '${normalized}' conflicts with the verified binding '${bound.sessionId}' for this conversation.`,
                code          : SESSION_CONFLICT_CODE,
                sessionId     : normalized,
                boundSessionId: bound.sessionId
            };
        }

        const retired = finalizeLogicalSession(db, normalized, {now});
        return {
            success              : retired.finalized,
            sessionId            : normalized,
            finalized            : retired.finalized,
            alreadyFinalized     : retired.alreadyFinalized,
            finalizedAt          : retired.finalizedAt != null ? new Date(retired.finalizedAt).toISOString() : null,
            queuedForFinalSummary: retired.queuedForFinalSummary
        };
    }

    if (!bound?.sessionId) {
        return {
            finalized: false,
            error    : 'Session not found',
            message  : 'Explicit close requires an owner-validated sessionId or a verified binding key.',
            code     : 'SESSION_NOT_FOUND'
        };
    }

    const retired = finalizeLogicalSession(db, bound.sessionId, {now});
    return {
        success              : retired.finalized,
        sessionId            : bound.sessionId,
        finalized            : retired.finalized,
        alreadyFinalized     : retired.alreadyFinalized,
        finalizedAt          : retired.finalizedAt != null ? new Date(retired.finalizedAt).toISOString() : null,
        queuedForFinalSummary: retired.queuedForFinalSummary
    };
}
